import { describe, expect, it } from 'vitest';
import { releaseCommandHash } from '@otherbench/core/domain/release-commands.js';
import { openDatabase } from '../src/db.js';
import { runMigrations } from '../src/migrations/index.js';
import { SqliteStore } from '../src/store.js';

function store(): { s: SqliteStore; db: ReturnType<typeof openDatabase> } {
  const db = openDatabase(':memory:');
  runMigrations(db);
  return { s: new SqliteStore(db), db };
}
const F = { appId: 'app-1', name: 'Test', purpose: 'check' as const, place: 'sandbox' as const, command: 'npm test', subfolder: '', timeoutMinutes: 5 };

describe('release commands in SQLite', () => {
  it('are approved only for exactly what was approved, and kept on this machine only', () => {
    const { s, db } = store();
    const seq = (db.prepare('SELECT MAX(seq) AS s FROM change_log').get() as { s: number | null }).s;
    const c = s.releaseCommands.create('c1', F);
    expect(c.approvedHash).toBeNull();
    expect(s.releaseCommands.approve('c1', 'f'.repeat(64))).toBeNull();
    const approved = s.releaseCommands.approve('c1', releaseCommandHash(c))!;
    expect(approved.approvedHash).toBe(releaseCommandHash(c));
    expect(s.releaseCommands.update('c1', { name: 'Tests' }).approvedHash).toBe(approved.approvedHash);
    expect(s.releaseCommands.update('c1', { command: 'npm test -- --x' }).approvedHash).toBeNull();
    // Never in the change log: no paired machine can send or receive one.
    expect((db.prepare('SELECT MAX(seq) AS s FROM change_log').get() as { s: number | null }).s).toBe(seq);
    expect(s.releaseCommands.list('app-1').map((r) => r.id)).toEqual(['c1']);
    expect(s.releaseCommands.list('other')).toEqual([]);
  });

  it('refuse what the table does not allow, and go with their app', () => {
    const { s, db } = store();
    expect(() => db.prepare("INSERT INTO release_command (id, app_id, name, purpose, place, command, timeout_minutes, created_at, updated_at) VALUES ('x', 'a', 'n', 'deploy', 'pc', 'c', 1, 0, 0)").run()).toThrow();
    s.apps.create({ id: 'app-1', name: 'App' });
    s.releaseCommands.create('c1', F);
    s.apps.delete('app-1');
    expect(s.releaseCommands.list()).toEqual([]);
  });
});
