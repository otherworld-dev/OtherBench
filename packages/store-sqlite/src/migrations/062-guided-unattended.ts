import type { Migration } from './types.js';

// Guided chats an add-on works in with nobody there (docs/features/guided-chats.md, "Unattended"). Local, like the rest
// of the row. Every guided chat already here is attended.
export const MIGRATION_062_GUIDED_UNATTENDED: Migration = {
  version: 62,
  name: '062-guided-unattended',
  sql: `ALTER TABLE guided_chat ADD COLUMN unattended INTEGER NOT NULL DEFAULT 0;`,
};
