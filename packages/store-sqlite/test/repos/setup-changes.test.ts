import { describe, expect, it } from 'vitest';
import { SYNC_TABLES } from '@otherbench/core/domain/sync.js';
import { InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { Store } from '@otherbench/core/ports/store.js';
import { SqliteStore } from '../../src/store.js';
import { freshDb, seedChatChain } from '../helpers.js';

const bytes = (text: string) => new Uint8Array(Buffer.from(text));
const create = (store: Store, id: string, createdAt = 1) =>
  store.setupChanges.create({
    id, chatId: 'c', messageId: 'm', folder: 'E:/app', checked: 'top', createdAt,
    files: [{ path: 'CLAUDE.md', before: bytes('old'), beforeHash: 'h1', afterHash: null }],
  });

describe.each([
  ['SqliteStore', (): Store => new SqliteStore(freshDb())],
  ['InMemoryStore', (): Store => new InMemoryStore()],
])('setupChanges (%s)', (_name, make) => {
  it('goes from open to waiting to answered, and drops the bytes with the answer', () => {
    const { setupChanges } = make();
    const store = { setupChanges } as Store;
    create(store, 'a');
    expect(setupChanges.get('a')).toMatchObject({ state: 'open', checked: 'top', folder: 'E:/app', files: [{ path: 'CLAUDE.md', beforeHash: 'h1', afterHash: null }] });
    expect(Buffer.from(setupChanges.get('a')!.files[0]!.before!).toString()).toBe('old');

    setupChanges.setBefore('a', { path: 'AGENTS.md', before: bytes('new'), beforeHash: 'h2' });
    setupChanges.setBefore('a', { path: 'CLAUDE.md', before: null, beforeHash: null });
    expect(setupChanges.get('a')!.files.map((f) => f.path)).toEqual(['AGENTS.md']);

    const rest = [{ path: 'AGENTS.md', before: bytes('new'), beforeHash: 'h2', afterHash: 'h2' }];
    setupChanges.finish('a', { checked: 'part', files: [{ path: '.mcp.json', before: null, beforeHash: null, afterHash: 'h3' }], rest });
    expect(setupChanges.get('a')).toMatchObject({ state: 'waiting', checked: 'part', files: [{ path: '.mcp.json', before: null, beforeHash: null, afterHash: 'h3' }] });

    expect(setupChanges.get('a')!.files).toHaveLength(1);
    expect(setupChanges.get('a')!.rest).toMatchObject([{ path: 'AGENTS.md', beforeHash: 'h2', afterHash: 'h2' }]);
    expect(Buffer.from(setupChanges.get('a')!.rest[0]!.before!).toString()).toBe('new');

    setupChanges.answer('a', 'kept');
    expect(setupChanges.get('a')).toMatchObject({ state: 'kept', files: [], rest: [] });
    setupChanges.clearAnswered();
    expect(setupChanges.get('a')).toBeNull();
  });

  it('lists by state, in the order they were made whatever the clock said, and removes', () => {
    const store = make();
    create(store, 'late', 5);
    create(store, 'early', 2);
    store.setupChanges.finish('late', { checked: 'links', files: [], rest: [] });
    expect(store.setupChanges.list(['open']).map((r) => r.id)).toEqual(['early']);
    create(store, 'same', 2);
    expect(store.setupChanges.list(['open', 'waiting']).map((r) => r.id)).toEqual(['late', 'early', 'same']);
    store.setupChanges.remove('early');
    store.setupChanges.remove('same');
    expect(store.setupChanges.list(['open'])).toEqual([]);
  });
});

describe('SqliteSetupChangeStore', () => {
  it('outlives its chat, and is never synced', () => {
    const db = freshDb();
    seedChatChain(db, { connectionId: 'conn', modelId: 'm', profileId: 'p', chatId: 'c' });
    const store = new SqliteStore(db);
    create(store, 'a');
    store.chats.delete('c');
    expect(store.setupChanges.get('a')?.files).toHaveLength(1);
    expect(SYNC_TABLES.map(String).filter((t) => t.startsWith('setup_change'))).toEqual([]);
  });
});
