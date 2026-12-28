import type { Migration } from './types.js';

// Engine sessions: which replies each engine's own session holds, in order, and whether it may no longer be resumed.
// caught_up: it was once sent a block of what another engine did meanwhile.
// Local, like job_chat and guided_chat: no sync triggers, as a session exists only on the machine that ran it. Unlike
// theirs, these rows go with the chat. message_id has no foreign key: a session still holds a reply that was deleted.
export const MIGRATION_069_ENGINE_SESSIONS: Migration = {
  version: 69,
  name: '069-engine-sessions',
  sql: `
CREATE TABLE engine_session (
  engine TEXT NOT NULL,
  session_id TEXT NOT NULL,
  chat_id TEXT NOT NULL REFERENCES chat(id) ON DELETE CASCADE,
  unsafe INTEGER NOT NULL DEFAULT 0,
  caught_up INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (engine, session_id)
);
CREATE INDEX engine_session_chat ON engine_session (chat_id);
CREATE TABLE engine_session_reply (
  engine TEXT NOT NULL,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY (engine, session_id, seq),
  FOREIGN KEY (engine, session_id) REFERENCES engine_session (engine, session_id) ON DELETE CASCADE
);
CREATE INDEX engine_session_reply_message ON engine_session_reply (message_id);
`,
};
