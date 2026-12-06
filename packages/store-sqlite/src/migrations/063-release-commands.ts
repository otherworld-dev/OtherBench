import type { Migration } from './types.js';

// Release commands (docs/features/release-commands.md): saved and approved at this machine, for releasing an app. Local
// to this machine and never synced, so no change-log triggers: an approval made here can never come from elsewhere.
export const MIGRATION_063_RELEASE_COMMANDS: Migration = {
  version: 63,
  name: '063-release-commands',
  sql: `CREATE TABLE release_command (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  name TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('check', 'build', 'sign', 'publish')),
  place TEXT NOT NULL CHECK (place IN ('sandbox', 'pc')),
  command TEXT NOT NULL,
  subfolder TEXT NOT NULL DEFAULT '',
  timeout_minutes INTEGER NOT NULL,
  approved_hash TEXT NULL,
  approved_at INTEGER NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_release_command_app ON release_command (app_id);`,
};
