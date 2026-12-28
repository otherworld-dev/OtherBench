import type { DatabaseSync } from 'node:sqlite';
import type { SetupChange, SetupChangeState, SetupChangeStore, SetupFile } from '@otherbench/core/ports/store.js';
import { atomic } from './util.js';

interface Row {
  id: string;
  chat_id: string;
  message_id: string;
  folder: string;
  state: SetupChangeState;
  checked: SetupChange['checked'];
  created_at: number;
}

const toChange = (r: Row): Omit<SetupChange, 'files'> => ({
  id: r.id,
  chatId: r.chat_id,
  messageId: r.message_id,
  folder: r.folder,
  state: r.state,
  checked: r.checked,
  createdAt: r.created_at,
});

/** Setup changes (migration 070): local to this machine, never synced. */
export class SqliteSetupChangeStore implements SetupChangeStore {
  constructor(private readonly db: DatabaseSync) {}

  create(c: Omit<SetupChange, 'state'>): void {
    atomic(this.db, () => {
      this.db
        .prepare("INSERT INTO setup_change (id, chat_id, message_id, folder, state, checked, created_at) VALUES (?, ?, ?, ?, 'open', ?, ?)")
        .run(c.id, c.chatId, c.messageId, c.folder, c.checked, c.createdAt);
      for (const f of c.files) this.insertFile(c.id, f);
    });
  }

  get(id: string): SetupChange | null {
    const row = this.db.prepare('SELECT * FROM setup_change WHERE id = ?').get(id) as unknown as Row | undefined;
    if (!row) return null;
    const files = this.db.prepare('SELECT path, before_bytes, before_hash, after_hash FROM setup_change_file WHERE change_id = ? ORDER BY path').all(id) as unknown as {
      path: string;
      before_bytes: Uint8Array | null;
      before_hash: string | null;
      after_hash: string | null;
    }[];
    return { ...toChange(row), files: files.map((f) => ({ path: f.path, before: f.before_bytes, beforeHash: f.before_hash, afterHash: f.after_hash })) };
  }

  list(states: readonly SetupChangeState[]): Omit<SetupChange, 'files'>[] {
    const rows = this.db.prepare(`SELECT * FROM setup_change WHERE state IN (${states.map(() => '?').join(', ')}) ORDER BY created_at, rowid`).all(...states) as unknown as Row[];
    return rows.map(toChange);
  }

  setBefore(id: string, file: Omit<SetupFile, 'afterHash'>): void {
    atomic(this.db, () => {
      this.dropFiles('change_id = ? AND path = ?', id, file.path);
      if (file.beforeHash !== null) this.insertFile(id, { ...file, afterHash: null });
    });
  }

  finish(id: string, { files, checked }: { files: SetupFile[]; checked: SetupChange['checked'] }): void {
    atomic(this.db, () => {
      this.dropFiles('change_id = ?', id);
      for (const f of files) this.insertFile(id, f);
      this.db.prepare("UPDATE setup_change SET state = 'waiting', checked = ? WHERE id = ?").run(checked, id);
    });
  }

  answer(id: string, state: 'kept' | 'undone'): void {
    atomic(this.db, () => {
      this.dropFiles('change_id = ?', id);
      this.db.prepare('UPDATE setup_change SET state = ? WHERE id = ?').run(state, id);
    });
  }

  remove(id: string): void {
    atomic(this.db, () => {
      this.dropFiles('change_id = ?', id);
      this.db.prepare('DELETE FROM setup_change WHERE id = ?').run(id);
    });
  }

  clearAnswered(): void {
    this.db.prepare("DELETE FROM setup_change WHERE state IN ('kept', 'undone')").run();
  }

  private insertFile(id: string, f: SetupFile): void {
    this.db.prepare('INSERT INTO setup_change_file (change_id, path, before_bytes, before_hash, after_hash) VALUES (?, ?, ?, ?, ?)').run(id, f.path, f.before, f.beforeHash, f.afterHash);
  }

  /** Deletes file rows with their pages zeroed: the bytes may hold a token, which a plain delete leaves in the database file. */
  private dropFiles(where: string, ...args: string[]): void {
    this.db.exec('PRAGMA secure_delete = ON');
    try {
      this.db.prepare(`DELETE FROM setup_change_file WHERE ${where}`).run(...args);
    } finally {
      this.db.exec('PRAGMA secure_delete = OFF');
    }
  }
}
