import type { DatabaseSync } from 'node:sqlite';
import { CHAT_FIELDS } from '@otherbench/core/domain/sync.js';
import { clockOf } from '../repos/clock.js';
import type { Migration } from './types.js';

// The chat's lock (core domain/chat-lock.ts): `job` for a job chat, `guided:<add-on id>` for an add-on's guided chat.
// Unlike job_chat and guided_chat, which stay on this machine, it is a column of the chat and syncs with it, so a paired
// machine knows the chat is locked and refuses to run it, take it over or widen it without the matching local row.
//
// It never changes once set: the trigger refuses any write that would clear or change it (the store and sync already
// never try; this is what holds if anything else does).
//
// Chats already locked by a local row get their marker here, re-stamped so the change is logged and reaches every
// paired machine on the next sync (sync takes a marker it doesn't have, and never drops one). A field never stamped on
// its own keeps the stamp the row had, as the chat store does, so re-stamping the row moves no other field.
export const MIGRATION_060_CHAT_LOCK: Migration = {
  version: 60,
  name: '060-chat-lock',
  sql: `
ALTER TABLE chat ADD COLUMN locked TEXT;
CREATE TRIGGER chat_lock_never_changes
BEFORE UPDATE OF locked ON chat
WHEN OLD.locked IS NOT NULL AND (NEW.locked IS NULL OR NEW.locked <> OLD.locked)
BEGIN
  SELECT RAISE(ABORT, 'A chat''s lock never changes.');
END;
`,
  run: (db: DatabaseSync) => {
    const rows = db
      .prepare(
        `SELECT c.id AS id, c.hlc AS hlc, c.field_hlc AS field_hlc, CASE WHEN g.chat_id IS NOT NULL THEN 'guided:' || g.addon_id ELSE 'job' END AS lock
         FROM chat c LEFT JOIN guided_chat g ON g.chat_id = c.id LEFT JOIN job_chat j ON j.chat_id = c.id
         WHERE c.locked IS NULL AND (g.chat_id IS NOT NULL OR j.chat_id IS NOT NULL)`
      )
      .all() as { id: string; hlc: string; field_hlc: string; lock: string }[];
    if (rows.length === 0) return;
    const clock = clockOf(db);
    for (const r of rows) {
      const fieldHlc = JSON.parse(r.field_hlc || '{}') as Record<string, string>;
      for (const f of Object.keys(CHAT_FIELDS)) fieldHlc[f] ??= r.hlc;
      db.prepare('UPDATE chat SET locked = ?, field_hlc = ?, hlc = ? WHERE id = ?').run(r.lock, JSON.stringify(fieldHlc), clock.stamp(), r.id);
    }
  },
};
