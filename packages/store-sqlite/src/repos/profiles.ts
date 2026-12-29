import type { DatabaseSync } from 'node:sqlite';
import type { ProfileRepo } from '@otherbench/core/ports/store.js';
import type { ModelParams, Profile, ToolPolicy } from '@otherbench/core/types/config.js';
import { SqliteCrudRepo, type CrudMapping } from './crud.js';
import { clockOf, type SyncClock } from './clock.js';
import { fromBool, fromJson, toBool, toJson } from './util.js';

// `profile.model_id` deliberately has no FK to `model.id` -- see the module
// comment in migrations/001-initial.ts. It is free text naming a model the
// app may never have discovered, so the repo layer must not add validation
// that assumes a matching `model` row exists.
const mapping: CrudMapping<Profile> = {
  table: 'profile',
  columns: [
    'id',
    'name',
    'description',
    'colour',
    'connection_id',
    'model_id',
    'system_prompt',
    'params',
    'tool_policy',
    'is_default',
    'archived_at',
    'use_global_memory',
    'browser_allowed_sites',
    'skills_off',
  ],
  toRow: (p) => [
    p.id,
    p.name,
    p.description,
    p.colour,
    p.connectionId,
    p.modelId,
    p.systemPrompt,
    toJson(p.params),
    toJson(p.toolPolicy),
    toBool(p.isDefault),
    p.archivedAt,
    toBool(p.useGlobalMemory !== false),
    toJson(p.browserAllowedSites ?? []),
    toJson(p.skillsOff ?? []),
  ],
  fromRow: (row) => ({
    id: row.id as string,
    name: row.name as string,
    description: row.description as string | null,
    colour: row.colour as string | null,
    connectionId: row.connection_id as string,
    modelId: row.model_id as string,
    systemPrompt: row.system_prompt as string | null,
    params: fromJson<ModelParams>(row.params as string),
    toolPolicy: fromJson<ToolPolicy>(row.tool_policy as string),
    isDefault: fromBool(row.is_default as number),
    archivedAt: row.archived_at as number | null,
    useGlobalMemory: fromBool(row.use_global_memory as number),
    browserAllowedSites: stringsFromRow(row.browser_allowed_sites),
    skillsOff: stringsFromRow(row.skills_off),
  }),
};

/**
 * The stored site list or skill names, or none when the column holds anything
 * but a JSON array of strings. A synced row never went through the profiles route; the
 * broker parses every entry again before matching it (browser-sites.ts), and
 * this only keeps a malformed row from breaking every read of the profile.
 */
function stringsFromRow(text: unknown): string[] {
  if (typeof text !== 'string') return [];
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export class SqliteProfileRepo implements ProfileRepo {
  private readonly crud: SqliteCrudRepo<Profile>;

  /** A synced table: `clock` stamps its changes (migration 013). */
  constructor(db: DatabaseSync, clock: SyncClock = clockOf(db)) {
    this.crud = new SqliteCrudRepo(db, mapping, clock);
  }

  create(p: Profile): Profile {
    return this.crud.create(p);
  }

  get(id: string): Profile | null {
    return this.crud.get(id);
  }

  list(): Profile[] {
    return this.crud.list();
  }

  update(id: string, patch: Partial<Omit<Profile, 'id'>>): Profile {
    return this.crud.update(id, patch);
  }

  delete(id: string): void {
    this.crud.delete(id);
  }
}
