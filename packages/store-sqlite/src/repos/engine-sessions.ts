import type { DatabaseSync } from 'node:sqlite';
import type { EngineId } from '@otherbench/core/domain/engine-traits.js';
import type { EngineSession, EngineSessionStore } from '@otherbench/core/ports/store.js';
import { atomic, fromBool, toBool } from './util.js';

/** Engine sessions (migration 069): local to this machine, never synced. */
export class SqliteEngineSessionStore implements EngineSessionStore {
  constructor(private readonly db: DatabaseSync) {}

  get(engine: EngineId, sessionId: string): EngineSession | null {
    const row = this.db.prepare('SELECT chat_id, unsafe, caught_up FROM engine_session WHERE engine = ? AND session_id = ?').get(engine, sessionId) as { chat_id: string; unsafe: number; caught_up: number } | undefined;
    if (!row) return null;
    const replies = this.db.prepare('SELECT message_id FROM engine_session_reply WHERE engine = ? AND session_id = ? ORDER BY seq').all(engine, sessionId) as { message_id: string }[];
    return { chatId: row.chat_id, engine, sessionId, messageIds: replies.map((r) => r.message_id), unsafe: fromBool(row.unsafe), caughtUp: fromBool(row.caught_up) };
  }

  /** Both rows or neither: a session is never left without the reply that made it. */
  hold({ chatId, engine, sessionId, messageId, caughtUp = false }: { chatId: string; engine: EngineId; sessionId: string; messageId: string; caughtUp?: boolean }): void {
    atomic(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO engine_session (engine, session_id, chat_id, unsafe, caught_up, updated_at) VALUES (?, ?, ?, 0, ?, ?)
           ON CONFLICT (engine, session_id) DO UPDATE SET caught_up = MAX(caught_up, excluded.caught_up), updated_at = excluded.updated_at`
        )
        .run(engine, sessionId, chatId, toBool(caughtUp), Date.now());
      const last = this.db.prepare('SELECT seq, message_id FROM engine_session_reply WHERE engine = ? AND session_id = ? ORDER BY seq DESC LIMIT 1').get(engine, sessionId) as
        | { seq: number; message_id: string }
        | undefined;
      if (last?.message_id === messageId) return;
      this.db.prepare('INSERT INTO engine_session_reply (engine, session_id, seq, message_id) VALUES (?, ?, ?, ?)').run(engine, sessionId, (last?.seq ?? -1) + 1, messageId);
    });
  }

  markUnsafe(engine: EngineId, sessionId: string): void {
    this.db.prepare('UPDATE engine_session SET unsafe = 1, updated_at = ? WHERE engine = ? AND session_id = ?').run(Date.now(), engine, sessionId);
  }

  markUnsafeHolding(messageId: string): void {
    this.db
      .prepare('UPDATE engine_session SET unsafe = 1, updated_at = ? WHERE (engine, session_id) IN (SELECT engine, session_id FROM engine_session_reply WHERE message_id = ?)')
      .run(Date.now(), messageId);
  }
}
