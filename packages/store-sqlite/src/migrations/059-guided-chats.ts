import type { Migration } from './types.js';

// Guided chats (docs/features/guided-chats.md): which chats an add-on made as guided chats, and what it handed in
// (its instructions, data shown to the model as data, and its tools' names, descriptions and schemas). Local, like
// job_chat: no sync triggers, so no paired machine ever sees or makes a row, and a chat is a guided chat only through a
// row this machine wrote. TurnRunner reads it for every turn; only the server's guided runner writes it.
export const MIGRATION_059_GUIDED_CHATS: Migration = {
  version: 59,
  name: '059-guided-chats',
  sql: `
CREATE TABLE guided_chat (
  chat_id TEXT PRIMARY KEY,
  addon_id TEXT NOT NULL,
  addon_name TEXT NOT NULL,
  instructions TEXT NOT NULL,
  data_json TEXT NOT NULL,
  tools_json TEXT NOT NULL,
  ended_reason TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX guided_chat_addon ON guided_chat (addon_id, created_at);
`,
};
