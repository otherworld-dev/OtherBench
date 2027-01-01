import { describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { ChatLockedError, guidedLock, INCOGNITO_APP_LOCK, INCOGNITO_LOCK, JOB_LOCK } from '@otherbench/core/domain/chat-lock.js';
import { encodeHlc } from '@otherbench/core/domain/hlc.js';
import type { ChangeRow } from '@otherbench/core/domain/sync.js';
import { InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { Store } from '@otherbench/core/ports/store.js';
import { openDatabase } from '../src/db.js';
import { runMigrations } from '../src/migrations/index.js';
import { MIGRATION_060_CHAT_LOCK } from '../src/migrations/060-chat-lock.js';
import { SqliteStore } from '../src/store.js';

/** A stamp newer than any this run makes (a minute ahead, which a peer may be). */
const soon = (counter: number, nodeId: string): string => encodeHlc(Date.now() + 60_000, counter, nodeId);

interface Node {
  id: string;
  db: DatabaseSync;
  store: SqliteStore;
}

function node(id: string): Node {
  const db = openDatabase(':memory:');
  runMigrations(db);
  db.prepare('UPDATE node_self SET id = ?').run(id);
  return { id, db, store: new SqliteStore(db) };
}

function pull(from: Node, to: Node, cursor = { seq: 0 }): void {
  for (;;) {
    const batch = from.store.sync.changesSince(cursor.seq, 1000);
    to.store.sync.apply(batch.rows);
    cursor.seq = batch.nextSeq;
    if (!batch.more) return;
  }
}

function seedProfile(store: Store): void {
  store.connections.create({ id: 'c1', name: 'C', kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
  store.models.create({
    id: 'm1', connectionId: 'c1', modelId: 'm', displayName: 'M', source: 'manual', supportsVision: false, supportsTools: false,
    supportsReasoning: false, contextWindow: null, maxOutput: null, priceInPer1m: null, priceOutPer1m: null, priceCachedPer1m: null, currency: 'USD',
  });
  store.profiles.create({
    id: 'p1', name: 'P', description: null, colour: null, connectionId: 'c1', modelId: 'm1', systemPrompt: null, params: {},
    toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: true, archivedAt: null,
  });
}

function chat(store: Store, id: string, over: Record<string, unknown> = {}): void {
  store.chats.create({ id, title: id, profileId: 'p1', headMessageId: null, workspace: null, pinned: false, archivedAt: null, ...over });
}

/** The chat's latest change on `n`, as `n` would send it. */
function chatChange(n: Node, id: string): Extract<ChangeRow, { op: 'upsert' }> {
  const rows = n.store.sync.changesSince(0, 10_000).rows.filter((r): r is Extract<ChangeRow, { op: 'upsert' }> => r.tbl === 'chat' && r.id === id && r.op === 'upsert');
  return rows[rows.length - 1]!;
}

/** `change` as a rogue or confused peer might send it: `row` changed and every field stamped newer. */
function forged(change: Extract<ChangeRow, { op: 'upsert' }>, row: Record<string, unknown>, by = 'rogue'): Extract<ChangeRow, { op: 'upsert' }> {
  const stamp = soon(1, by);
  const fieldHlc = Object.fromEntries(Object.keys(change.fieldHlc ?? {}).map((f) => [f, stamp]));
  return { ...change, row: { ...change.row, ...row }, hlc: stamp, fieldHlc };
}

describe.each([
  ['SqliteStore', (): Store => node('pc').store],
  ['InMemoryStore', (): Store => new InMemoryStore()],
])('a locked chat in the store (%s)', (_name, make) => {
  const store = (): Store => {
    const s = make();
    seedProfile(s);
    chat(s, 'g', { locked: guidedLock('helper'), memoryExcluded: true });
    chat(s, 'j', { locked: JOB_LOCK, workspace: { kind: 'machine', nodeId: s.nodes.self().id, root: 'E:\\jobs\\one' } });
    chat(s, 'plain');
    return s;
  };

  it('keeps its lock whatever a patch says', () => {
    const s = store();
    s.chats.update('g', { title: 'Renamed', locked: null });
    s.chats.update('j', { locked: 'something-else' });
    expect(s.chats.get('g')).toMatchObject({ title: 'Renamed', locked: 'guided:helper' });
    expect(s.chats.get('j')!.locked).toBe('job');
  });

  it('refuses every change that would move or widen a guided chat, for any caller', () => {
    const s = store();
    s.apps.create({ id: 'app1', name: 'App' });
    s.projects.create({ id: 'proj', name: 'P', workspaceRoot: null, defaultProfileId: null });
    const patches = [{ runsOn: 'laptop' }, { workspace: { kind: 'machine', nodeId: s.nodes.self().id, root: 'E:\\x' } }, { folders: [{ workspace: { kind: 'machine', nodeId: s.nodes.self().id, root: 'E:\\y' }, access: 'read' }] }, { appId: 'app1' }, { projectId: 'proj' }, { autoMode: true }, { planMode: true }];
    for (const patch of patches) expect(() => s.chats.update('g', patch as never), JSON.stringify(patch)).toThrow(ChatLockedError);
    expect(s.chats.get('g')).toMatchObject({ runsOn: s.nodes.self().id, workspace: null, appId: null, projectId: null, autoMode: false });
    // What changes nothing passes.
    s.chats.update('g', { workspace: null, appId: null, autoMode: false, pinned: true });
    expect(s.chats.get('g')!.pinned).toBe(true);
  });

  it('keeps a guided chat listed under an app there, until the app goes', () => {
    const s = store();
    s.apps.create({ id: 'app1', name: 'App' });
    s.apps.create({ id: 'app2', name: 'Other' });
    chat(s, 'filed', { locked: guidedLock('helper'), appId: 'app1' });
    for (const patch of [{ appId: 'app2' }, { projectId: 'proj' }, { workspace: { kind: 'machine', nodeId: s.nodes.self().id, root: 'E:\\x' } }]) expect(() => s.chats.update('filed', patch as never)).toThrow(ChatLockedError);
    s.apps.delete('app1');
    expect(s.apps.get('app1')).toBeNull();
    expect(s.chats.get('filed')).toMatchObject({ appId: null, locked: 'guided:helper', workspace: null });
  });

  it('refuses moving a job chat or changing its folder, and leaves an ordinary chat alone', () => {
    const s = store();
    for (const patch of [{ runsOn: 'laptop' }, { workspace: { kind: 'machine', nodeId: s.nodes.self().id, root: 'E:\\other' } }]) expect(() => s.chats.update('j', patch as never)).toThrow(ChatLockedError);
    s.chats.update('plain', { runsOn: 'laptop', autoMode: true });
    expect(s.chats.get('plain')).toMatchObject({ runsOn: 'laptop', autoMode: true, locked: null });
  });
});

describe('a locked chat across machines', () => {
  function made(): { a: Node; b: Node } {
    const a = node('pc');
    const b = node('laptop');
    seedProfile(a.store);
    chat(a.store, 'g', { locked: guidedLock('helper'), memoryExcluded: true });
    chat(a.store, 'j', { locked: JOB_LOCK });
    pull(a, b);
    return { a, b };
  }

  it('travels with the chat, so the other machine knows it is locked, and by which add-on', () => {
    const { b } = made();
    expect(b.store.chats.get('g')!.locked).toBe('guided:helper');
    expect(b.store.chats.get('j')!.locked).toBe('job');
    // The other machine has no row, only the lock.
    expect(b.store.guidedChats.get('g')).toBeNull();
    expect(b.store.jobChats.folderFor('j')).toBeNull();
  });

  it('the other machine refuses to take it over or widen it, as the making one does', () => {
    const { b } = made();
    expect(() => b.store.chats.update('g', { runsOn: 'laptop' })).toThrow(ChatLockedError);
    expect(() => b.store.chats.update('j', { runsOn: 'laptop' })).toThrow(ChatLockedError);
    expect(() => b.store.chats.update('g', { autoMode: true })).toThrow(ChatLockedError);
  });

  it('is listed under its app on the other machine too, where only the app going takes it out', () => {
    const a = node('pc');
    const b = node('laptop');
    seedProfile(a.store);
    a.store.apps.create({ id: 'app1', name: 'App' });
    a.store.apps.create({ id: 'app2', name: 'Other' });
    chat(a.store, 'g', { locked: guidedLock('helper'), appId: 'app1' });
    const toB = { seq: 0 };
    const toA = { seq: 0 };
    pull(a, b, toB);
    expect(b.store.chats.get('g')).toMatchObject({ appId: 'app1', workspace: null });
    expect(b.store.guidedChats.get('g')).toBeNull();
    const change = chatChange(a, 'g');
    b.store.sync.apply([forged(change, { app_id: 'app2' })]);
    expect(b.store.chats.get('g')!.appId).toBe('app1');
    // Deleted on the laptop: the chat leaves it there, and on the PC once that syncs.
    b.store.apps.delete('app1');
    expect(b.store.chats.get('g')!.appId).toBeNull();
    pull(b, a, toA);
    expect(a.store.apps.get('app1')).toBeNull();
    expect(a.store.chats.get('g')).toMatchObject({ appId: null, locked: 'guided:helper', runsOn: 'pc', workspace: null });
  });

  describe('arriving before its app', () => {
    function early(): { a: Node; b: Node; fromA: { seq: number }; change: () => Extract<ChangeRow, { op: 'upsert' }> } {
      const a = node('pc');
      const b = node('laptop');
      seedProfile(a.store);
      a.store.apps.create({ id: 'app1', name: 'App' });
      a.store.apps.create({ id: 'app2', name: 'Other' });
      chat(a.store, 'g', { locked: guidedLock('helper'), appId: 'app1' });
      const rows = a.store.sync.changesSince(0, 1000).rows;
      b.store.sync.apply(rows.filter((r) => r.tbl !== 'app'));
      expect(b.store.chats.get('g')!.appId).toBeNull();
      const apps = rows.filter((r) => r.tbl === 'app');
      b.store.sync.apply(apps);
      expect(b.store.chats.get('g')!.appId).toBeNull();
      return { a, b, fromA: { seq: 0 }, change: () => chatChange(a, 'g') };
    }

    it('joins it when the chat next changes, and then takes no other', () => {
      const { a, b, change } = early();
      a.store.chats.update('g', { title: 'Renamed' });
      b.store.sync.apply([change()]);
      expect(b.store.chats.get('g')).toMatchObject({ appId: 'app1', title: 'Renamed', runsOn: 'pc' });
      b.store.sync.apply([forged(change(), { app_id: 'app2' }, 'pc')]);
      expect(b.store.chats.get('g')!.appId).toBe('app1');
    });

    it('is not put in an app by another lock, another machine, or a move stamped elsewhere', () => {
      const { b, change } = early();
      const genuine = change();
      b.store.sync.apply([forged(genuine, { app_id: 'app2' }, 'rogue')]);
      b.store.sync.apply([{ ...genuine, row: { ...genuine.row, app_id: 'app2', locked: guidedLock('other') } }]);
      b.store.sync.apply([{ ...genuine, row: { ...genuine.row, app_id: 'app2', locked: null } }]);
      b.store.sync.apply([{ ...genuine, row: { ...genuine.row, app_id: 'app2', runs_on: 'rogue' } }]);
      expect(b.store.chats.get('g')!.appId).toBeNull();
      expect(() => b.store.chats.update('g', { appId: 'app1' })).toThrow(ChatLockedError);
      b.store.sync.apply([genuine]);
      expect(b.store.chats.get('g')!.appId).toBe('app1');
    });

    it('is never put back on once taken out, and never moved on the machine that made it', () => {
      const { a, b, change } = early();
      const genuine = change();
      a.store.chats.update('g', { appId: null });
      b.store.sync.apply([change()]);
      b.store.sync.apply([genuine]);
      expect(b.store.chats.get('g')!.appId).toBeNull();
      a.store.sync.apply([forged(genuine, { app_id: 'app2' }, 'pc')]);
      expect(a.store.chats.get('g')!.appId).toBeNull();
    });

    it('reaches a third machine through it, which joins it the same way', () => {
      const { a, b, change } = early();
      const c = node('third');
      pull(b, c);
      expect(c.store.chats.get('g')!.appId).toBeNull();
      a.store.chats.update('g', { title: 'Renamed' });
      c.store.sync.apply([change()]);
      expect(c.store.chats.get('g')!.appId).toBe('app1');
    });
  });

  it("leaves its app when the app's deletion comes from a machine that never had the chat", () => {
    const a = node('pc');
    const b = node('laptop');
    seedProfile(a.store);
    a.store.apps.create({ id: 'app1', name: 'App' });
    const fromA = { seq: 0 };
    const fromB = { seq: 0 };
    pull(a, b, fromA);
    chat(a.store, 'g', { locked: guidedLock('helper'), appId: 'app1' });
    chat(a.store, 'plain', { appId: 'app1' });
    b.store.apps.delete('app1');
    pull(b, a, fromB);
    expect(a.store.apps.get('app1')).toBeNull();
    expect(a.store.chats.get('g')).toMatchObject({ appId: null, locked: 'guided:helper' });
    // An ordinary chat can be moved anywhere, so it is left as it was.
    expect(a.store.chats.get('plain')!.appId).toBe('app1');
    pull(a, b, fromA);
    pull(b, a, fromB);
    expect(b.store.chats.get('g')!.appId).toBeNull();
    expect(a.store.chats.get('g')!.appId).toBeNull();
    const stamp = (n: Node): string => (JSON.parse((n.db.prepare('SELECT field_hlc FROM chat WHERE id = ?').get('g') as { field_hlc: string }).field_hlc) as Record<string, string>)['appId']!;
    expect(stamp(a)).toBe(stamp(b));
  });

  it('can be taken out of an app that is already gone', () => {
    const a = node('pc');
    seedProfile(a.store);
    a.store.apps.create({ id: 'app1', name: 'App' });
    chat(a.store, 'g', { locked: guidedLock('helper'), appId: 'app1' });
    a.db.prepare("DELETE FROM app WHERE id = 'app1'").run();
    a.store.chats.update('g', { appId: null });
    expect(a.store.chats.get('g')!.appId).toBeNull();
  });

  it("leaves every chat and the app where they were when one chat won't leave", () => {
    const a = node('pc');
    seedProfile(a.store);
    a.store.apps.create({ id: 'app1', name: 'App' });
    for (const id of ['c1', 'c2', 'c3']) chat(a.store, id, { appId: 'app1' });
    a.db.exec("CREATE TRIGGER stuck BEFORE UPDATE OF app_id ON chat WHEN OLD.id = 'c2' BEGIN SELECT RAISE(ABORT, 'stuck'); END");
    const changes = a.store.sync.changesSince(0, 1000).nextSeq;
    const check = (): void => {
      expect(a.store.apps.get('app1')).not.toBeNull();
      expect(['c1', 'c2', 'c3'].map((id) => a.store.chats.get(id)!.appId)).toEqual(['app1', 'app1', 'app1']);
      expect(a.store.sync.changesSince(0, 1000).nextSeq).toBe(changes);
    };
    expect(() => a.store.apps.delete('app1')).toThrow(/stuck/);
    check();
    // Inside a caller's transaction that carries on, too.
    a.store.transaction(() => expect(() => a.store.apps.delete('app1')).toThrow(/stuck/));
    check();
    a.db.exec('DROP TRIGGER stuck');
    a.store.apps.delete('app1');
    expect(a.store.apps.get('app1')).toBeNull();
  });

  it("can't be cleared or changed by a sync, however new its stamps", () => {
    const { a, b } = made();
    const change = chatChange(a, 'g');
    b.store.sync.apply([forged(change, { locked: null, title: 'Taken' })]);
    expect(b.store.chats.get('g')).toMatchObject({ locked: 'guided:helper', title: 'Taken' });
    b.store.sync.apply([forged(change, { locked: 'guided:someone-else' }, 'rogue2')]);
    expect(b.store.chats.get('g')!.locked).toBe('guided:helper');
    // Nor moved, given a folder or Auto by one: those fields keep what this machine has.
    b.store.sync.apply([forged(change, { runs_on: 'laptop', auto_mode: 1, plan_mode: 1, workspace_root: 'E:\\x', workspace_node: 'laptop' }, 'rogue3')]);
    expect(b.store.chats.get('g')).toMatchObject({ runsOn: 'pc', autoMode: false, planMode: false, workspace: null });
  });

  it("can't be planted on an ordinary chat here as junk by another machine, only as a real job or guided lock", () => {
    const a = node('pc');
    const b = node('laptop');
    seedProfile(a.store);
    chat(a.store, 'plain');
    pull(a, b);
    const change = chatChange(a, 'plain');
    for (const [i, junk] of ['', 'x', 5, true, 'guided:Bad Id'].entries()) {
      b.store.sync.apply([forged(change, { locked: junk }, `rogue${i}`)]);
      expect(b.store.chats.get('plain')!.locked, JSON.stringify(junk)).toBeNull();
    }
  });

  it('keeps a lock this build does not know on a chat new here, so it refuses everything, and never writes a non-text one', () => {
    const { a, b } = made();
    const change = chatChange(a, 'g');
    b.store.sync.apply([{ ...change, id: 'new1', row: { ...change.row, id: 'new1', locked: 'from-the-future' } }]);
    expect(b.store.chats.get('new1')!.locked).toBe('from-the-future');
    b.store.sync.apply([{ ...change, id: 'new2', row: { ...change.row, id: 'new2', locked: 5 } }]);
    expect(b.store.chats.get('new2')!.locked).toBe('unknown');
  });

  it('puts a copy changed before its lock came back as the making machine has it, once the lock arrives', () => {
    const a = node('pc');
    const b = node('laptop');
    seedProfile(a.store);
    chat(a.store, 'old');
    const fromA = { seq: 0 };
    pull(a, b, fromA);
    // On the laptop, before the lock exists: taken over ("Run it here instead") and made Auto.
    b.store.chats.update('old', { runsOn: 'laptop', autoMode: true, title: 'Laptop title' });
    // The PC's chat gets its lock (as migration 060 gives it, with a new stamp), and the laptop pulls it.
    const change = chatChange(a, 'old');
    b.store.sync.apply([{ ...change, row: { ...change.row, locked: guidedLock('helper') }, hlc: soon(9, 'pc') }]);
    expect(b.store.chats.get('old')).toMatchObject({ locked: 'guided:helper', runsOn: 'pc', autoMode: false, title: 'Laptop title' });
  });

  it('is taken by a copy that had none (synced before the lock existed), and kept from then on', () => {
    const a = node('pc');
    const b = node('laptop');
    seedProfile(a.store);
    chat(a.store, 'old');
    pull(a, b);
    expect(b.store.chats.get('old')!.locked).toBeNull();
    const change = chatChange(a, 'old');
    b.store.sync.apply([{ ...change, row: { ...change.row, locked: JOB_LOCK } }]);
    expect(b.store.chats.get('old')!.locked).toBe('job');
  });

  it('is refused by the database itself when anything writes it directly', () => {
    const { b } = made();
    expect(() => b.db.prepare('UPDATE chat SET locked = NULL WHERE id = ?').run('g')).toThrow(/lock never changes/);
    expect(() => b.db.prepare("UPDATE chat SET locked = 'job' WHERE id = ?").run('g')).toThrow(/lock never changes/);
    expect(b.store.chats.get('g')!.locked).toBe('guided:helper');
  });
});

describe('an incognito chat across machines (docs/features/incognito-chat.md)', () => {
  function made(): { a: Node; b: Node } {
    const a = node('pc');
    const b = node('laptop');
    seedProfile(a.store);
    a.store.projects.create({ id: 'proj', name: 'Shop', workspaceRoot: null, defaultProfileId: null });
    chat(a.store, 'i', { locked: INCOGNITO_LOCK, memoryExcluded: true });
    pull(a, b);
    return { a, b };
  }

  it('travels with its lock and stays out of memory', () => {
    const { b } = made();
    expect(b.store.chats.get('i')).toMatchObject({ locked: 'incognito', memoryExcluded: true, projectId: null, appId: null, workspace: null });
  });

  it('takes no project, app, folder or memory from another machine, however new its stamps; other changes still come', () => {
    const { a, b } = made();
    const change = chatChange(a, 'i');
    b.store.sync.apply([forged(change, { project_id: 'proj', memory_excluded: 0, workspace_root: 'E:\\x', workspace_node: 'laptop', folders: '[{"path":"E:\\\\y","access":"read"}]', title: 'Renamed', auto_mode: 1 })]);
    expect(b.store.chats.get('i')).toMatchObject({ projectId: null, memoryExcluded: true, workspace: null, title: 'Renamed', autoMode: true });
    expect(b.store.chats.get('i')!.folders ?? []).toEqual([]);
    // And it may still move machine.
    b.store.sync.apply([forged(change, { runs_on: 'laptop' }, 'rogue2')]);
    expect(b.store.chats.get('i')!.runsOn).toBe('laptop');
  });

  it('arrives blank even when the first copy a machine gets says otherwise', () => {
    const { a, b } = made();
    const change = chatChange(a, 'i');
    b.store.sync.apply([{ ...change, id: 'new-i', row: { ...change.row, id: 'new-i', project_id: 'proj', memory_excluded: 0, workspace_root: 'E:\\x', workspace_node: 'laptop' } }]);
    expect(b.store.chats.get('new-i')).toMatchObject({ locked: 'incognito', projectId: null, memoryExcluded: true, workspace: null });
  });

  it("can't be planted on an ordinary chat here by another machine", () => {
    const a = node('pc');
    const b = node('laptop');
    seedProfile(a.store);
    chat(a.store, 'plain');
    pull(a, b);
    b.store.sync.apply([forged(chatChange(a, 'plain'), { locked: INCOGNITO_LOCK })]);
    expect(b.store.chats.get('plain')!.locked).toBeNull();
  });
});

describe("an app's incognito chat across machines (docs/features/incognito-chat.md)", () => {
  function made(): { a: Node; b: Node } {
    const a = node('pc');
    const b = node('laptop');
    seedProfile(a.store);
    a.store.projects.create({ id: 'proj', name: 'Shop', workspaceRoot: null, defaultProfileId: null });
    a.store.apps.create({ id: 'app', name: 'App', workspaceRoot: 'E:\\x', defaultProfileId: null });
    chat(a.store, 'i', { locked: INCOGNITO_APP_LOCK, memoryExcluded: true, appId: 'app', workspace: a.store.apps.get('app')!.workspace });
    pull(a, b);
    return { a, b };
  }

  it('travels with its lock, app and folder', () => {
    const { a, b } = made();
    expect(b.store.chats.get('i')).toMatchObject({ locked: 'incognito-app', memoryExcluded: true, appId: 'app', projectId: null, workspace: a.store.chats.get('i')!.workspace });
  });

  it("follows its app's folder, and takes no project, extra folder or memory", () => {
    const { a, b } = made();
    const change = chatChange(a, 'i');
    b.store.sync.apply([forged(change, { project_id: 'proj', memory_excluded: 0, workspace_root: 'E:\\y', folders: '[{"path":"E:\\\\z","access":"read"}]' })]);
    const got = b.store.chats.get('i')!;
    expect(got).toMatchObject({ appId: 'app', projectId: null, memoryExcluded: true, workspace: { root: 'E:\\y' } });
    expect(got.folders ?? []).toEqual([]);
  });

  it('arrives without a project, extra folder or memory even when its first copy has them', () => {
    const { a, b } = made();
    const change = chatChange(a, 'i');
    b.store.sync.apply([{ ...change, id: 'new-i', row: { ...change.row, id: 'new-i', project_id: 'proj', memory_excluded: 0 } }]);
    expect(b.store.chats.get('new-i')).toMatchObject({ locked: 'incognito-app', projectId: null, memoryExcluded: true, appId: 'app', workspace: { root: 'E:\\x' } });
  });
});

describe('migration 060', () => {
  it('adds the column and its trigger to a database from before it', () => {
    const db = openDatabase(':memory:');
    runMigrations(db);
    const cols = (db.prepare('PRAGMA table_info(chat)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain('locked');
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'chat_lock_never_changes'").get()).toBeDefined();
  });

  it('locks chats already locked by a local row, and re-stamps them so the lock reaches paired machines', () => {
    // Chats locked by a local row but with no lock yet, as a database from before 060 has them; then its backfill.
    const db = openDatabase(':memory:');
    runMigrations(db);
    const before = new SqliteStore(db);
    seedProfile(before);
    for (const id of ['g', 'j', 'plain']) before.chats.create({ id, title: id, profileId: 'p1', headMessageId: null, workspace: null, pinned: false, archivedAt: null });
    before.jobChats.add('j', 'E:\\jobs\\one');
    before.guidedChats.add({ chatId: 'g', addonId: 'helper', addonName: 'Helper', instructions: '', data: [], tools: [] });
    const hlcOf = (id: string): string => (db.prepare('SELECT hlc FROM chat WHERE id = ?').get(id) as { hlc: string }).hlc;
    const stamps = { g: hlcOf('g'), j: hlcOf('j'), plain: hlcOf('plain') };
    const seq = (db.prepare('SELECT MAX(seq) AS s FROM change_log').get() as { s: number }).s;
    MIGRATION_060_CHAT_LOCK.run!(db);
    const after = new SqliteStore(db);
    expect(after.chats.get('g')!.locked).toBe('guided:helper');
    expect(after.chats.get('j')!.locked).toBe('job');
    expect(after.chats.get('plain')!.locked).toBeNull();
    expect(hlcOf('g')).not.toBe(stamps.g);
    expect(hlcOf('j')).not.toBe(stamps.j);
    expect(hlcOf('plain')).toBe(stamps.plain);
    const logged = (db.prepare("SELECT row_id FROM change_log WHERE seq > ? AND tbl = 'chat' ORDER BY seq").all(seq) as { row_id: string }[]).map((r) => r.row_id);
    expect(logged.sort()).toEqual(['g', 'j']);
  });
});
