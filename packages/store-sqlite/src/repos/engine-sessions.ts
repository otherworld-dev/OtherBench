import type { DatabaseSync } from 'node:sqlite';
import type { EngineId } from '@otherbench/core/domain/engine-traits.js';
import type { EngineSession, EngineSessionStore } from '@otherbench/core/ports/store.js';

/** Engine sessions (migration 069): local to this machine, never synced. */
export class SqliteEngineSessionStore implements EngineSessionStore {
  constructor(private readonly db: DatabaseSync) {}

  get(engine: EngineId, sessionId: string): EngineSession | null {
    const row = this.db.prepare('SELECT chat_id, unsafe FROM engine_session WHERE engine = ? AND session_id = ?').get(engine, sessionId) as { chat_id: string; unsafe: number } | undefined;
    if (!row) return null;
    const replies = this.db.prepare('SELECT message_id FROM engine_session_reply WHERE engine = ? AND session_id = ? ORDER BY seq').all(engine, sessionId) as { message_id: string }[];
    return { chatId: row.chat_id, engine, sessionId, messageIds: replies.map((r) => r.message_id), unsafe: row.unsafe === 1 };
  }

  /** In its own transaction, unless the caller already opened one: a session is never left without the reply that made it. */
  hold(input: { chatId: string; engine: EngineId; sessionId: string; messageId: string }): void {
    if (this.db.isTransaction) return this.write(input);
    this.db.exec('BEGIN');
    try {
      this.write(input);
      this.db.exec('COMMIT');
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private write({ chatId, engine, sessionId, messageId }: { chatId: string; engine: EngineId; sessionId: string; messageId: string }): void {
    this.db
      .prepare(
        `INSERT INTO engine_session (engine, session_id, chat_id, unsafe, updated_at) VALUES (?, ?, ?, 0, ?)
         ON CONFLICT (engine, session_id) DO UPDATE SET updated_at = excluded.updated_at`
      )
      .run(engine, sessionId, chatId, Date.now());
    const last = this.db.prepare('SELECT seq, message_id FROM engine_session_reply WHERE engine = ? AND session_id = ? ORDER BY seq DESC LIMIT 1').get(engine, sessionId) as
      | { seq: number; message_id: string }
      | undefined;
    if (last?.message_id === messageId) return;
    this.db.prepare('INSERT INTO engine_session_reply (engine, session_id, seq, message_id) VALUES (?, ?, ?, ?)').run(engine, sessionId, (last?.seq ?? -1) + 1, messageId);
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
