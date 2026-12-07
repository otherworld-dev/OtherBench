import type { Migration } from './types.js';

// Release checks on an Android emulator (docs/features/release-commands.md): a third place, and the AVD it starts. The
// place's CHECK can't be changed in place in SQLite, so the table is made again with the rows as they were. Local to this
// machine, like the rest of the table.
export const MIGRATION_066_RELEASE_COMMAND_EMULATOR: Migration = {
  version: 66,
  name: '066-release-command-emulator',
  sql: `CREATE TABLE release_command_new (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  name TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('check', 'build', 'sign', 'publish')),
  place TEXT NOT NULL CHECK (place IN ('sandbox', 'pc', 'emulator')),
  command TEXT NOT NULL,
  subfolder TEXT NOT NULL DEFAULT '',
  timeout_minutes INTEGER NOT NULL,
  approved_hash TEXT NULL,
  approved_at INTEGER NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  optional INTEGER NOT NULL DEFAULT 0,
  avd TEXT NOT NULL DEFAULT ''
);
INSERT INTO release_command_new (id, app_id, name, purpose, place, command, subfolder, timeout_minutes, approved_hash, approved_at, created_at, updated_at, optional)
  SELECT id, app_id, name, purpose, place, command, subfolder, timeout_minutes, approved_hash, approved_at, created_at, updated_at, optional FROM release_command;
DROP TABLE release_command;
ALTER TABLE release_command_new RENAME TO release_command;
CREATE INDEX idx_release_command_app ON release_command (app_id);`,
};
