import type { Migration } from './types.js';

// An optional release check (docs/features/release-commands.md): one OtherBench can't run here is reported as not run,
// and the release goes on. Local to this machine, like the rest of the table.
export const MIGRATION_065_RELEASE_COMMAND_OPTIONAL: Migration = {
  version: 65,
  name: '065-release-command-optional',
  sql: `ALTER TABLE release_command ADD COLUMN optional INTEGER NOT NULL DEFAULT 0;`,
};
