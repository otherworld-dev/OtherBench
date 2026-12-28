import { describe, expect, it } from 'vitest';
import { SYNC_TABLES } from '@otherbench/core/domain/sync.js';
import { InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { Store } from '@otherbench/core/ports/store.js';
import { SqliteStore } from '../../src/store.js';
import { freshDb, seedChatChain } from '../helpers.js';

const chat = (id: string) => ({ id, title: 'Test', profileId: 'p', headMessageId: null, workspace: null, pinned: false, archivedAt: null });

/** Each store holding two chats, 'c' and 'd'. */
function sqlite(): Store {
  const db = freshDb();
  seedChatChain(db, { connectionId: 'conn', modelId: 'm', profileId: 'p', chatId: 'c' });
  const store = new SqliteStore(db);
  store.chats.create(chat('d'));
  return store;
}
function memory(): Store {
  const store = new InMemoryStore();
  store.chats.create(chat('c'));
  store.chats.create(chat('d'));
  return store;
}

const hold = (store: Store, messageId: string, sessionId = 'S', chatId = 'c') => store.engineSessions.hold({ chatId, engine: 'claude_code', sessionId, messageId });

describe.each([
  ['SqliteStore', sqlite],
  ['InMemoryStore', memory],
])('engineSessions (%s)', (_name, make) => {
  it('keeps the replies in order and marks by reply', () => {
    const store = make();
    hold(store, 'a');
    hold(store, 'b');
    hold(store, 'b');
    expect(store.engineSessions.get('claude_code', 'S')).toEqual({ chatId: 'c', engine: 'claude_code', sessionId: 'S', messageIds: ['a', 'b'], unsafe: false, caughtUp: false });
    store.engineSessions.markUnsafeHolding('a');
    expect(store.engineSessions.get('claude_code', 'S')?.unsafe).toBe(true);
    expect(store.engineSessions.get('claude_code', 'other')).toBeNull();
  });

  it('adds a reply again when another came after it', () => {
    const store = make();
    for (const id of ['a', 'b', 'a']) hold(store, id);
    expect(store.engineSessions.get('claude_code', 'S')?.messageIds).toEqual(['a', 'b', 'a']);
  });

  it('remembers that a session was sent a catch-up, whatever it holds after', () => {
    const store = make();
    hold(store, 'a');
    store.engineSessions.hold({ chatId: 'c', engine: 'claude_code', sessionId: 'S', messageId: 'b', caughtUp: true });
    expect(store.engineSessions.get('claude_code', 'S')).toMatchObject({ messageIds: ['a', 'b'], caughtUp: true });
    hold(store, 'd');
    expect(store.engineSessions.get('claude_code', 'S')).toMatchObject({ messageIds: ['a', 'b', 'd'], caughtUp: true });
  });

  it('marks every session holding the reply, and no other', () => {
    const store = make();
    hold(store, 'a', 'one');
    hold(store, 'a', 'two');
    hold(store, 'b', 'three');
    store.engineSessions.markUnsafeHolding('a');
    expect(['one', 'two', 'three'].map((s) => store.engineSessions.get('claude_code', s)?.unsafe)).toEqual([true, true, false]);
  });

  it('keeps engines apart under one session id', () => {
    const store = make();
    hold(store, 'a');
    store.engineSessions.hold({ chatId: 'c', engine: 'api', sessionId: 'S', messageId: 'b' });
    store.engineSessions.markUnsafe('api', 'S');
    expect(store.engineSessions.get('claude_code', 'S')).toMatchObject({ messageIds: ['a'], unsafe: false });
    expect(store.engineSessions.get('api', 'S')).toMatchObject({ messageIds: ['b'], unsafe: true });
  });

  it('marks a session unsafe without making one, and holding more leaves it unsafe', () => {
    const store = make();
    store.engineSessions.markUnsafe('claude_code', 'S');
    expect(store.engineSessions.get('claude_code', 'S')).toBeNull();
    hold(store, 'a');
    store.engineSessions.markUnsafe('claude_code', 'S');
    hold(store, 'b');
    expect(store.engineSessions.get('claude_code', 'S')).toMatchObject({ messageIds: ['a', 'b'], unsafe: true });
  });

  it("forgets a deleted chat's sessions and no other's", () => {
    const store = make();
    hold(store, 'a');
    hold(store, 'b', 'T', 'd');
    store.chats.delete('c');
    expect(store.engineSessions.get('claude_code', 'S')).toBeNull();
    expect(store.engineSessions.get('claude_code', 'T')?.messageIds).toEqual(['b']);
  });

  it('refuses a session for a chat that is not there', () => {
    const store = make();
    expect(() => hold(store, 'a', 'S', 'gone')).toThrow(/FOREIGN KEY/);
    expect(store.engineSessions.get('claude_code', 'S')).toBeNull();
  });
});

describe('the engine session tables', () => {
  it('are local: not synced, with no sync triggers', () => {
    const db = freshDb();
    try {
      for (const table of ['engine_session', 'engine_session_reply']) {
        expect(SYNC_TABLES).not.toContain(table);
        expect(db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND tbl_name = ?').all('table', table)).toHaveLength(1);
        expect(db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND tbl_name = ?').all('trigger', table)).toEqual([]);
      }
    } finally {
      db.close();
    }
  });

  it("drop a deleted chat's replies with its sessions", () => {
    const db = freshDb();
    try {
      seedChatChain(db, { connectionId: 'conn', modelId: 'm', profileId: 'p', chatId: 'c' });
      const store = new SqliteStore(db);
      hold(store, 'a');
      store.chats.delete('c');
      expect(db.prepare('SELECT * FROM engine_session_reply').all()).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe('SqliteEngineSessionStore.hold', () => {
  const failing = () => {
    const db = freshDb();
    seedChatChain(db, { connectionId: 'conn', modelId: 'm', profileId: 'p', chatId: 'c' });
    db.exec("CREATE TRIGGER no_reply BEFORE INSERT ON engine_session_reply BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    return { db, store: new SqliteStore(db) };
  };

  it('writes both rows or neither', () => {
    const { db, store } = failing();
    expect(() => hold(store, 'a')).toThrow(/disk full/);
    expect(store.engineSessions.get('claude_code', 'S')).toBeNull();
    expect(db.isTransaction).toBe(false);
  });

  it("takes back both rows inside a caller's transaction, and leaves that open", () => {
    const { db, store } = failing();
    db.exec('BEGIN');
    expect(() => hold(store, 'a')).toThrow(/disk full/);
    expect(store.engineSessions.get('claude_code', 'S')).toBeNull();
    expect(db.isTransaction).toBe(true);
    db.exec('COMMIT');
  });

  it("joins a transaction that is already open, and leaves ending it to its owner", () => {
    const db = freshDb();
    seedChatChain(db, { connectionId: 'conn', modelId: 'm', profileId: 'p', chatId: 'c' });
    const store = new SqliteStore(db);
    db.exec('BEGIN');
    hold(store, 'a');
    expect(db.isTransaction).toBe(true);
    db.exec('ROLLBACK');
    expect(store.engineSessions.get('claude_code', 'S')).toBeNull();
  });
});
