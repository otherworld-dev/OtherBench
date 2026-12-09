import type { Migration } from './types.js';

// The user's own note on a chat (spec 2026-12-09-chat-notes-design): plain text, never sent to a model. It is a synced
// chat field of its own (CHAT_FIELDS.notes), like dealt_with_at, so a note written on one machine shows on the others.
// Adding a column doesn't touch hlc, so no sync trigger changes here. NULL means no note.
export const MIGRATION_068_CHAT_NOTES: Migration = {
  version: 68,
  name: '068-chat-notes',
  sql: `
ALTER TABLE chat ADD COLUMN notes TEXT NULL;
`,
};
