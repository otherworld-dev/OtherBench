import type { DatabaseSync } from 'node:sqlite';
import { releaseCommandHash, type ReleaseCommand, type ReleaseCommandFields } from '@otherbench/core/domain/release-commands.js';
import type { ReleaseCommandStore } from '@otherbench/core/ports/store.js';

interface Row {
  id: string;
  app_id: string;
  name: string;
  purpose: string;
  place: string;
  command: string;
  subfolder: string;
  timeout_minutes: number;
  optional: number;
  avd: string;
  approved_hash: string | null;
  approved_at: number | null;
  created_at: number;
  updated_at: number;
}

const fromRow = (r: Row): ReleaseCommand => ({
  id: r.id,
  appId: r.app_id,
  name: r.name,
  purpose: r.purpose as ReleaseCommand['purpose'],
  place: r.place as ReleaseCommand['place'],
  command: r.command,
  subfolder: r.subfolder,
  timeoutMinutes: r.timeout_minutes,
  optional: r.optional === 1,
  avd: r.avd,
  approvedHash: r.approved_hash,
  approvedAt: r.approved_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** Release commands (migration 063): local to this machine, never in the change log. */
export class SqliteReleaseCommandStore implements ReleaseCommandStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = Date.now
  ) {}

  list(appId?: string): ReleaseCommand[] {
    const rows = (appId === undefined
      ? this.db.prepare('SELECT * FROM release_command ORDER BY created_at, id').all()
      : this.db.prepare('SELECT * FROM release_command WHERE app_id = ? ORDER BY created_at, id').all(appId)) as unknown as Row[];
    return rows.map(fromRow);
  }

  get(id: string): ReleaseCommand | null {
    const r = this.db.prepare('SELECT * FROM release_command WHERE id = ?').get(id) as Row | undefined;
    return r ? fromRow(r) : null;
  }

  create(id: string, f: ReleaseCommandFields): ReleaseCommand {
    const at = this.now();
    this.db
      .prepare('INSERT INTO release_command (id, app_id, name, purpose, place, command, subfolder, timeout_minutes, optional, avd, approved_hash, approved_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)')
      .run(id, f.appId, f.name, f.purpose, f.place, f.command, f.subfolder, f.timeoutMinutes, f.optional === true ? 1 : 0, f.avd ?? '', at, at);
    return this.get(id)!;
  }

  update(id: string, f: Partial<Omit<ReleaseCommandFields, 'appId'>>): ReleaseCommand {
    const cur = this.get(id);
    if (!cur) throw new Error(`There is no release command "${id}".`);
    const next = { ...cur, ...f };
    // The approval stays only if it is still of exactly this.
    const keep = cur.approvedHash !== null && cur.approvedHash === releaseCommandHash(next);
    this.db
      .prepare('UPDATE release_command SET name = ?, purpose = ?, place = ?, command = ?, subfolder = ?, timeout_minutes = ?, optional = ?, avd = ?, approved_hash = ?, approved_at = ?, updated_at = ? WHERE id = ?')
      .run(next.name, next.purpose, next.place, next.command, next.subfolder, next.timeoutMinutes, next.optional === true ? 1 : 0, next.avd ?? '', keep ? cur.approvedHash : null, keep ? cur.approvedAt : null, this.now(), id);
    return this.get(id)!;
  }

  approve(id: string, hash: string): ReleaseCommand | null {
    const cur = this.get(id);
    if (!cur || hash !== releaseCommandHash(cur)) return null;
    this.db.prepare('UPDATE release_command SET approved_hash = ?, approved_at = ? WHERE id = ?').run(hash, this.now(), id);
    return this.get(id);
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM release_command WHERE id = ?').run(id);
  }

  deleteForApp(appId: string): void {
    this.db.prepare('DELETE FROM release_command WHERE app_id = ?').run(appId);
  }
}
