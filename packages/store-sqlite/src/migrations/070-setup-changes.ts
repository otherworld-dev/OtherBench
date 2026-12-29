import type { Migration } from './types.js';

// Setup files a reply's command changed (docs/features/setup-changes.md). before_bytes may hold a token, so it is
// local like engine_session (no sync triggers) and goes once the change is answered. chat_id and message_id have no
// foreign key: a change nobody answered must outlast its chat, or Claude Code would start on files nobody looked at.
export const MIGRATION_070_SETUP_CHANGES: Migration = {
  version: 70,
  name: '070-setup-changes',
  sql: `
CREATE TABLE setup_change (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'waiting', 'kept', 'undone')),
  checked TEXT NOT NULL CHECK (checked IN ('all', 'links', 'top', 'part')),
  created_at INTEGER NOT NULL
);
CREATE TABLE setup_change_file (
  change_id TEXT NOT NULL REFERENCES setup_change(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  before_bytes BLOB,
  before_hash TEXT,
  after_hash TEXT,
  PRIMARY KEY (change_id, path)
);
`,
};
