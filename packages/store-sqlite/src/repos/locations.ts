import type { DatabaseSync } from 'node:sqlite';
import type { LocationRepo } from '@otherbench/core/ports/store.js';
import type { Location, LocationPath } from '@otherbench/core/types/workspace.js';
import { SqliteCrudRepo, type CrudMapping } from './crud.js';
import { clockOf, type SyncClock } from './clock.js';

const mapping: CrudMapping<Location> = {
  table: 'location',
  columns: ['id', 'name', 'chat_prefix'],
  toRow: (l) => [l.id, l.name, l.chatPrefix ?? null],
  fromRow: (row) => ({
    id: row.id as string,
    name: row.name as string,
    ...(typeof row.chat_prefix === 'string' ? { chatPrefix: row.chat_prefix } : {}),
  }),
};

function pathFromRow(row: Record<string, unknown>): LocationPath {
  return { locationId: row.location_id as string, nodeId: row.node_id as string, path: row.path as string };
}

/** Locations and each machine's path for them (migration 011). */
export class SqliteLocationRepo implements LocationRepo {
  private readonly crud: SqliteCrudRepo<Location>;

  /** Both tables are synced: `clock` stamps their changes (migration 013). */
  constructor(
    private readonly db: DatabaseSync,
    private readonly clock: SyncClock = clockOf(db)
  ) {
    this.crud = new SqliteCrudRepo(db, mapping, clock);
  }

  list(): Location[] {
    const rows = this.db.prepare('SELECT * FROM location ORDER BY name COLLATE NOCASE ASC, id ASC').all() as Record<string, unknown>[];
    return rows.map((r) => mapping.fromRow(r));
  }

  get(id: string): Location | null {
    return this.crud.get(id);
  }

  create(l: Location): Location {
    return this.crud.create({ id: l.id, name: l.name, ...(l.chatPrefix !== undefined ? { chatPrefix: l.chatPrefix } : {}) });
  }

  /** `chatPrefix: null` removes it. */
  update(id: string, patch: { name?: string; chatPrefix?: string | null }): Location {
    const { chatPrefix, ...rest } = patch;
    this.crud.update(id, chatPrefix === undefined ? rest : { ...rest, chatPrefix: chatPrefix ?? undefined });
    const updated = this.crud.get(id);
    if (!updated) throw new Error(`location: not found: ${id}`);
    return updated;
  }

  /**
   * Its paths cascade away and chats and projects using it lose their folder
   * (both foreign keys, migration 011); the subpaths are cleared here so no
   * orphaned half of a folder is left behind.
   */
  delete(id: string): void {
    this.db.prepare('UPDATE chat SET workspace_subpath = NULL WHERE workspace_location_id = ?').run(id);
    this.db.prepare('UPDATE project SET workspace_subpath = NULL WHERE workspace_location_id = ?').run(id);
    this.crud.delete(id);
  }

  allPaths(): LocationPath[] {
    return (this.db.prepare('SELECT * FROM location_path ORDER BY location_id, node_id').all() as Record<string, unknown>[]).map(pathFromRow);
  }

  paths(locationId: string): LocationPath[] {
    return (this.db.prepare('SELECT * FROM location_path WHERE location_id = ? ORDER BY node_id').all(locationId) as Record<string, unknown>[]).map(
      pathFromRow
    );
  }

  pathsSetHere(nodeId: string): LocationPath[] {
    return (
      this.db.prepare('SELECT * FROM location_path WHERE node_id = ? AND set_here = 1 ORDER BY location_id').all(nodeId) as Record<string, unknown>[]
    ).map(pathFromRow);
  }

  pathsForNode(nodeId: string): LocationPath[] {
    return (this.db.prepare('SELECT * FROM location_path WHERE node_id = ? ORDER BY location_id').all(nodeId) as Record<string, unknown>[]).map(
      pathFromRow
    );
  }

  /** An unknown location fails on the foreign key. */
  setPath(p: LocationPath): LocationPath {
    this.db
      .prepare(
        `INSERT INTO location_path (location_id, node_id, path, hlc, set_here) VALUES (?, ?, ?, ?, 1)
         ON CONFLICT (location_id, node_id) DO UPDATE SET path = excluded.path, hlc = excluded.hlc, set_here = 1`
      )
      .run(p.locationId, p.nodeId, p.path, this.clock.stamp());
    // Set again after being removed: the removal no longer stands.
    this.db.prepare("DELETE FROM tombstone WHERE tbl = 'location_path' AND row_id = ?").run(`${p.locationId}:${p.nodeId}`);
    return { locationId: p.locationId, nodeId: p.nodeId, path: p.path };
  }

  deletePath(locationId: string, nodeId: string): void {
    this.clock.markDelete();
    this.db.prepare('DELETE FROM location_path WHERE location_id = ? AND node_id = ?').run(locationId, nodeId);
  }
}
