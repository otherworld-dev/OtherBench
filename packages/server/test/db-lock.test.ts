import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { acquireDbLock, DatabaseLockedError, liveLockHolder } from '../src/db-lock.js';
import { createContainer } from '../src/container.js';

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'otherbench-dblock-'));
  dbPath = join(dir, 'otherbench.db');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('acquireDbLock', () => {
  it('writes <db>.lock holding this process id, and release removes it', () => {
    const lock = acquireDbLock(dbPath);

    expect(lock).not.toBeNull();
    const held = JSON.parse(readFileSync(`${dbPath}.lock`, 'utf8')) as { pid: number; startedAt: number };
    expect(held.pid).toBe(process.pid);
    expect(typeof held.startedAt).toBe('number');

    lock!.release();
    expect(existsSync(`${dbPath}.lock`)).toBe(false);
  });

  it('refuses a second lock while the holder is alive, naming the holder and the lock file', () => {
    const lock = acquireDbLock(dbPath);

    let thrown: unknown;
    try {
      acquireDbLock(dbPath);
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(DatabaseLockedError);
    expect((thrown as DatabaseLockedError).holderPid).toBe(process.pid);
    // Deleting the file wouldn't help: the holder is really there.
    expect((thrown as Error).message).not.toContain('delete');
    lock!.release();
  });

  it('takes over from a killed server whose process id another program has since been given', async () => {
    const module = pathToFileURL(join(import.meta.dirname, '../src/db-lock.ts')).href;
    const code = `const { acquireDbLock } = await import(${JSON.stringify(module)}); globalThis.lock = acquireDbLock(${JSON.stringify(dbPath)}); console.log('held'); setInterval(() => {}, 1000);`;
    const server = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await once(server.stdout, 'data');
      expect(() => acquireDbLock(dbPath)).toThrow(DatabaseLockedError);
      expect(liveLockHolder(dbPath)).toBe(server.pid);
    } finally {
      const gone = once(server, 'exit');
      server.kill('SIGKILL');
      await gone;
    }
    const left = JSON.parse(readFileSync(`${dbPath}.lock`, 'utf8')) as { pid: number };
    expect(left.pid).toBe(server.pid);

    // As after its id went to something else: every id counts as running.
    const someoneHasThatId = () => true;
    expect(liveLockHolder(dbPath, someoneHasThatId)).toBeNull();
    const lock = acquireDbLock(dbPath, { isAlive: someoneHasThatId });
    expect((JSON.parse(readFileSync(`${dbPath}.lock`, 'utf8')) as { pid: number }).pid).toBe(process.pid);
    lock!.release();
  });

  it('refuses a running server even when its process id looks dead', () => {
    const lock = acquireDbLock(dbPath);

    expect(() => acquireDbLock(dbPath, { isAlive: () => false })).toThrow(DatabaseLockedError);
    expect(liveLockHolder(dbPath, () => false)).toBe(process.pid);
    lock!.release();
  });

  it('goes by the process id where the lock file can only be read, as SQLite then locks nobody out', () => {
    const running = `${dbPath}.running`;
    writeFileSync(running, '');
    chmodSync(running, 0o444);
    try {
      const lock = acquireDbLock(dbPath);
      expect(() => acquireDbLock(dbPath)).toThrow(DatabaseLockedError);
      expect(liveLockHolder(dbPath)).toBe(process.pid);
      lock!.release();
    } finally {
      chmodSync(running, 0o644);
    }
  });

  it('leaves nothing beside the database but its empty lock file', () => {
    const lock = acquireDbLock(dbPath);
    expect(readdirSync(dir).sort()).toEqual(['otherbench.db.lock', 'otherbench.db.running']);
    lock!.release();
    expect(readdirSync(dir)).toEqual(['otherbench.db.running']);
    expect(statSync(`${dbPath}.running`).size).toBe(0);
  });

  it('can be taken again after a refusal, and after a release', () => {
    const now = Date.now();
    writeFileSync(`${dbPath}.lock`, JSON.stringify({ pid: 4572, startedAt: now }));
    expect(() => acquireDbLock(dbPath, { isAlive: () => true })).toThrow(/delete/);

    const lock = acquireDbLock(dbPath, { isAlive: () => false });
    lock!.release();
    acquireDbLock(dbPath)!.release();
  });

  it('takes over a stale lock whose holder is dead', () => {
    writeFileSync(`${dbPath}.lock`, JSON.stringify({ pid: 999_999, startedAt: 1 }));

    const lock = acquireDbLock(dbPath, { isAlive: () => false });

    const held = JSON.parse(readFileSync(`${dbPath}.lock`, 'utf8')) as { pid: number };
    expect(held.pid).toBe(process.pid);
    lock!.release();
  });

  it('takes over a lock written before the machine last booted, even if its pid is alive again', () => {
    // After a reboot the old pid is often handed straight to a system process.
    writeFileSync(`${dbPath}.lock`, JSON.stringify({ pid: 4572, startedAt: 1_000_000 }));

    const lock = acquireDbLock(dbPath, { isAlive: () => true, bootedAt: () => 2_000_000 });

    const held = JSON.parse(readFileSync(`${dbPath}.lock`, 'utf8')) as { pid: number };
    expect(held.pid).toBe(process.pid);
    lock!.release();
  });

  it('still refuses a live holder that took the lock since the last boot', () => {
    writeFileSync(`${dbPath}.lock`, JSON.stringify({ pid: 4572, startedAt: 2_000_000 }));

    expect(() => acquireDbLock(dbPath, { isAlive: () => true, bootedAt: () => 1_000_000 })).toThrow(
      DatabaseLockedError
    );
  });

  it('treats an unreadable lock file (a crash mid-write) as stale', () => {
    writeFileSync(`${dbPath}.lock`, '{"pid": 12');

    const lock = acquireDbLock(dbPath, { isAlive: () => true });

    expect(lock).not.toBeNull();
    lock!.release();
  });

  it('release never deletes a lock that now belongs to someone else', () => {
    const lock = acquireDbLock(dbPath);
    writeFileSync(`${dbPath}.lock`, JSON.stringify({ pid: 424242, startedAt: 2 }));

    lock!.release();

    expect(existsSync(`${dbPath}.lock`)).toBe(true);
  });

  it('release is idempotent', () => {
    const lock = acquireDbLock(dbPath);

    lock!.release();
    expect(() => lock!.release()).not.toThrow();
  });

  it('takes no lock for an in-memory database', () => {
    expect(acquireDbLock(':memory:')).toBeNull();
  });
});

describe('liveLockHolder', () => {
  it('names a live holder that took the lock since the last boot, and ignores one from before it', () => {
    writeFileSync(`${dbPath}.lock`, JSON.stringify({ pid: 4572, startedAt: 2_000_000 }));

    expect(liveLockHolder(dbPath, () => true, () => 1_000_000)).toBe(4572);
    expect(liveLockHolder(dbPath, () => true, () => 3_000_000)).toBeNull();
    // Only looking: another version's folder gets no new file.
    expect(readdirSync(dir)).toEqual(['otherbench.db.lock']);
  });
});

describe('createContainer and the database lock', () => {
  it('refuses a second container on the same database until the first is closed', async () => {
    const secretsPath = join(dir, 'secrets.json');
    const first = await createContainer({ dbPath, secretsPath });

    await expect(createContainer({ dbPath, secretsPath })).rejects.toBeInstanceOf(DatabaseLockedError);

    first.close();
    const second = await createContainer({ dbPath, secretsPath });
    second.close();
    expect(existsSync(`${dbPath}.lock`)).toBe(false);
  });

  it('releases the lock if startup fails after taking it', async () => {
    // A directory where the database file should be makes `openDatabase`
    // throw -- after the lock is taken, before any container exists to be
    // closed, and without leaving an open SQLite handle behind (which
    // Windows would then refuse to let afterEach delete).
    mkdirSync(dbPath);

    await expect(createContainer({ dbPath, secretsPath: join(dir, 'secrets.json') })).rejects.toThrow();

    expect(existsSync(`${dbPath}.lock`)).toBe(false);
  });
});
