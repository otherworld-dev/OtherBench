import type { DatabaseSync } from 'node:sqlite';
import { clockOf } from '../repos/clock.js';
import type { Migration } from './types.js';

// Setup files a reply's command changed (docs/features/setup-changes.md). before_bytes may hold a token, so it is
// local like engine_session (no sync triggers) and goes once the change is answered. chat_id and message_id have no
// foreign key: a change nobody answered must outlast its chat, or Claude Code would start on files nobody looked at.
//
// From this version `agentUserSettings` also sends the user's global CLAUDE.md to engines that aren't Claude Code
// (docs/features/shared-rules.md). A profile on another connection may hold it from before, when it did nothing and
// wasn't shown, so it goes off there. Re-stamped, so paired machines take it and an older row of theirs doesn't win;
// rows already right are left alone, so two machines doing this at once don't send each other everything.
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
  run: (db: DatabaseSync) => {
    const rows = db.prepare(`SELECT p.id AS id, p.tool_policy AS policy FROM profile p LEFT JOIN connection c ON c.id = p.connection_id WHERE c.kind IS NOT 'claude_code'`).all() as { id: string; policy: string }[];
    for (const { id, policy } of rows) {
      const parsed = objectIn(policy);
      if (!parsed?.agentUserSettings) continue;
      db.prepare('UPDATE profile SET tool_policy = ?, hlc = ? WHERE id = ?').run(JSON.stringify({ ...parsed, agentUserSettings: false }), clockOf(db).stamp(), id);
    }
  },
};

/** The JSON object in a stored value; null for anything else, which is left as it is. */
function objectIn(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
