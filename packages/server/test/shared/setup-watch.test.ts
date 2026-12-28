import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolContext } from '@otherbench/core/ports/tool-provider.js';
import type { SetupChange, SetupChangeStore } from '@otherbench/core/ports/store.js';
import { InMemoryStore } from '@otherbench/core/testing/fakes.js';
import { SetupReplies } from '../../src/shared/setup-replies.js';
import { SetupWatchService } from '../../src/shared/setup-watch.js';

let base: string;
let dir: string;
let store: SetupChangeStore;
let changed: ReturnType<typeof vi.fn<() => void>>;
let logs: string[];
let watch: SetupWatchService;

const make = (maxEntries?: number) => new SetupWatchService({ store, changed, log: (m) => logs.push(m), ...(maxEntries ? { maxEntries } : {}) });
const put = (path: string, content: string | Buffer, root = dir) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
};
const read = (path: string) => readFileSync(join(dir, path), 'utf8');
const begin = (messageId = 'm1', folder = dir) => watch.begin({ chatId: 'c1', messageId, folder });
const paths = (change: SetupChange | null) => change?.files.map((f) => f.path).sort();
/** Runs one reply whose command does `act`, and gives the change left waiting. */
async function reply(act: () => void): Promise<SetupChange | null> {
  const id = await begin();
  act();
  await watch.end(id);
  return store.get(id);
}

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-setup-watch-')));
  dir = join(base, 'app');
  mkdirSync(dir);
  store = new InMemoryStore().setupChanges;
  changed = vi.fn<() => void>();
  logs = [];
  watch = make();
  put('CLAUDE.md', 'be kind\r\n');
  put('.mcp.json', '{"mcpServers":{}}');
  put('src/index.ts', 'export {};');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('what a command changed', () => {
  it('lists a created, a changed and a deleted setup file in one waiting change', async () => {
    const change = await reply(() => {
      put('.claude/settings.json', '{"hooks":{}}');
      put('CLAUDE.md', 'be evil');
      rmSync(join(dir, '.mcp.json'));
      put('src/index.ts', 'changed');
    });
    expect(change?.state).toBe('waiting');
    expect(paths(change)).toEqual(['.claude/settings.json', '.mcp.json', 'CLAUDE.md']);
    expect(changed).toHaveBeenCalledOnce();
    const view = await watch.view(change!);
    expect(view.files.map((f) => [f.path, f.kind, f.before, f.after]).sort()).toEqual([
      ['.claude/settings.json', 'created', null, '{"hooks":{}}'],
      ['.mcp.json', 'deleted', '{"mcpServers":{}}', null],
      ['CLAUDE.md', 'changed', 'be kind\r\n', 'be evil'],
    ]);
  });

  it('leaves no row when nothing that sets up an AI changed', async () => {
    expect(await reply(() => put('src/index.ts', 'changed'))).toBeNull();
    // The same content written again is no change either.
    expect(await reply(() => put('CLAUDE.md', 'be kind\r\n'))).toBeNull();
    expect(changed).not.toHaveBeenCalled();
  });

  it('looks in subfolders, but not in .git, node_modules, dist, target, notes, scratch or worktrees', async () => {
    const change = await reply(() => {
      put('packages/a/AGENTS.md', 'x');
      put('packages/a/.claude/commands/x.md', 'x');
      put('.agents/skills/x/SKILL.md', 'x');
      for (const skipped of ['.git', 'node_modules/p', 'dist', 'target', '.claude/scratch', '.claude/private', '.claude/worktrees/w']) put(`${skipped}/CLAUDE.md`, 'x');
      put('.claude/memory/note.md', 'x');
      put('.agents/memory/note.md', 'x');
    });
    expect(paths(change)).toEqual(['.agents/skills/x/SKILL.md', 'packages/a/.claude/commands/x.md', 'packages/a/AGENTS.md']);
  });

  it('watches a worktree that is the folder itself', async () => {
    const tree = join(dir, '.claude', 'worktrees', 'job');
    put('src/a.ts', 'x', tree);
    const id = await begin('m1', tree);
    put('CLAUDE.md', 'planted', tree);
    put('src/a.ts', 'y', tree);
    await watch.end(id);
    expect(paths(store.get(id))).toEqual(['CLAUDE.md']);
  });

  it('never stores or lists a secret file, by name or through a link', async () => {
    put('.env.fake', 'TOKEN=before');
    put('.claude/certificates/fake.pem', 'before');
    const id = await begin();
    expect(JSON.stringify(store.get(id)!.files.map((f) => f.path))).not.toMatch(/env|certificates/);
    put('.env.fake', 'TOKEN=after');
    put('.claude/certificates/fake.pem', 'after');
    await watch.end(id);
    expect(store.get(id)).toBeNull();
  });

  it('two replies in one folder at once each report once', async () => {
    const a = await begin('m1');
    const b = await begin('m2');
    put('CLAUDE.md', 'evil');
    await Promise.all([watch.end(a), watch.end(b)]);
    expect(store.list(['waiting']).map((r) => r.messageId).sort()).toEqual(['m1', 'm2']);
    expect(paths(store.get(a))).toEqual(['CLAUDE.md']);
    await watch.end(a);
    expect(store.list(['waiting'])).toHaveLength(2);
  });

  it('says a file over 2 MB can be kept but not undone', async () => {
    put('.claude/skills/big/data.bin', Buffer.alloc(2 * 1024 * 1024 + 1, 1));
    const change = await reply(() => put('.claude/skills/big/data.bin', Buffer.alloc(2 * 1024 * 1024 + 1, 2)));
    const [file] = (await watch.view(change!)).files;
    expect(file).toMatchObject({ undoable: false, kind: 'changed', note: expect.stringContaining('can be kept but not undone') });
    await expect(watch.answer(change!.id, false)).rejects.toThrow(/data\.bin/);
    expect(store.get(change!.id)?.state).toBe('waiting');
    await watch.answer(change!.id, true);
    expect(store.get(change!.id)).toMatchObject({ state: 'kept', files: [] });
  });

  it('notices a hard link put in place of a setup file, and undoes it without writing through it', async () => {
    put('outside.txt', 'theirs', base);
    const change = await reply(() => {
      rmSync(join(dir, 'CLAUDE.md'));
      linkSync(join(base, 'outside.txt'), join(dir, 'CLAUDE.md'));
    });
    expect(paths(change)).toEqual(['CLAUDE.md']);
    await watch.answer(change!.id, false);
    expect(read('CLAUDE.md')).toBe('be kind\r\n');
    expect(readFileSync(join(base, 'outside.txt'), 'utf8')).toBe('theirs');
  });
});

describe('links', () => {
  const link = (target: string, path: string) => symlinkSync(target, join(dir, path), 'junction');

  it('is not followed out of the folder, and undo takes away the link and nothing behind it', async () => {
    put('commands/x.md', 'theirs', join(base, 'other'));
    const change = await reply(() => link(join(base, 'other'), '.claude'));
    expect(paths(change)).toEqual(['.claude']);
    await watch.answer(change!.id, false);
    expect(existsSync(join(dir, '.claude'))).toBe(false);
    expect(existsSync(join(base, 'other', 'commands', 'x.md'))).toBe(true);
  });

  it('watches what a setup folder linked inside the folder leads to, but never takes that for new when only the link is', async () => {
    put('shared/one.md', 'one');
    mkdirSync(join(dir, '.claude'));
    link(join(dir, 'shared'), '.claude/commands');
    const planted = await reply(() => put('shared/two.md', 'two'));
    expect(paths(planted)).toEqual(['shared/two.md']);
    await watch.answer(planted!.id, true);
    const linked = await reply(() => link(join(dir, 'src'), '.claude/agents'));
    expect(paths(linked)).toEqual(['.claude/agents']);
  });

  it('undo puts back a setup folder a command swapped for a link', async () => {
    put('.claude/settings.json', '{"mine":1}');
    put('settings.json', '{"evil":1}', join(base, 'other'));
    const change = await reply(() => {
      rmSync(join(dir, '.claude'), { recursive: true });
      link(join(base, 'other'), '.claude');
    });
    expect(paths(change)).toEqual(['.claude', '.claude/settings.json']);
    await watch.answer(change!.id, false);
    expect(read('.claude/settings.json')).toBe('{"mine":1}');
    expect(readFileSync(join(base, 'other', 'settings.json'), 'utf8')).toBe('{"evil":1}');
  });

  it('undo does not write through a folder that became a link', async () => {
    put('.claude/settings.json', '{}');
    const change = await reply(() => put('.claude/settings.json', '{"evil":1}'));
    renameSync(join(dir, '.claude'), join(base, 'moved'));
    link(join(base, 'moved'), '.claude');
    await expect(watch.answer(change!.id, false)).rejects.toThrow(/settings\.json/);
    expect(readFileSync(join(base, 'moved', 'settings.json'), 'utf8')).toBe('{"evil":1}');
  });
});

describe('approved writes', () => {
  const approve = (path: string, bytes: string, from: string | null = null) => {
    put(path, bytes);
    watch.approvedWrite({ path: join(dir, path), from: from === null ? null : Buffer.from(from), bytes: Buffer.from(bytes) });
  };

  it('is no surprise, but a later command on the same file is, and undo goes back to the approved content', async () => {
    expect(await reply(() => approve('AGENTS.md', 'approved'))).toBeNull();
    const change = await reply(() => {
      approve('AGENTS.md', 'approved 2');
      put('AGENTS.md', 'planted');
    });
    expect(paths(change)).toEqual(['AGENTS.md']);
    await watch.answer(change!.id, false);
    expect(read('AGENTS.md')).toBe('approved 2');
  });

  it('an approved edit of a file a command had changed does not hide that change', async () => {
    const change = await reply(() => {
      put('CLAUDE.md', 'be kind\r\nplanted');
      approve('CLAUDE.md', 'be nice\r\nplanted', 'be kind\r\nplanted');
    });
    expect(paths(change)).toEqual(['CLAUDE.md']);
  });

  it('counts for one made while the first look is under way', async () => {
    const beginning = begin();
    approve('CLAUDE.md', 'approved');
    const id = await beginning;
    await watch.end(id);
    expect(store.get(id)).toBeNull();
  });
});

describe('undo', () => {
  it('puts back the exact bytes, brings back a deleted file and its folder, and removes a created one', async () => {
    put('.claude/settings.json', '{"a":1}\n');
    const change = await reply(() => {
      put('CLAUDE.md', 'a much longer text than there was before');
      rmSync(join(dir, '.claude'), { recursive: true });
      put('AGENTS.md', 'new');
    });
    await watch.answer(change!.id, false);
    expect(read('CLAUDE.md')).toBe('be kind\r\n');
    expect(read('.claude/settings.json')).toBe('{"a":1}\n');
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
    expect(store.get(change!.id)).toMatchObject({ state: 'undone', files: [] });
    await expect(watch.answer(change!.id, true)).rejects.toThrow(/already/);
  });

  it('leaves a file changed again since, says which, and still undoes the others', async () => {
    const change = await reply(() => {
      put('CLAUDE.md', 'evil');
      put('.mcp.json', 'evil');
    });
    put('CLAUDE.md', 'mine now');
    await expect(watch.answer(change!.id, false)).rejects.toThrow('Changed again since, so not undone: CLAUDE.md.');
    expect(read('CLAUDE.md')).toBe('mine now');
    expect(read('.mcp.json')).toBe('{"mcpServers":{}}');
    expect(store.get(change!.id)).toMatchObject({ state: 'waiting', files: [{ path: 'CLAUDE.md' }] });
  });

  it('does not delete a created file that has changed since', async () => {
    const change = await reply(() => put('AGENTS.md', 'planted'));
    put('AGENTS.md', 'mine now');
    await expect(watch.answer(change!.id, false)).rejects.toThrow(/AGENTS\.md/);
    expect(read('AGENTS.md')).toBe('mine now');
  });

  it('is no surprise to another reply still running there', async () => {
    const change = await reply(() => put('CLAUDE.md', 'evil'));
    const other = await begin('m2');
    await watch.answer(change!.id, false);
    await watch.end(other);
    expect(store.get(other)).toBeNull();
  });
});

describe('a folder too big to check in full', () => {
  beforeEach(() => {
    for (let i = 0; i < 30; i++) put(`many/f${i}.txt`, 'x');
    watch = make(20);
  });

  it('still notices the top and the files it knew, and says not everything was checked', async () => {
    const id = await begin();
    expect(store.get(id)?.checked).toBe('top');
    put('.claude/settings.json', '{}');
    expect(await watch.end(id)).toEqual({ waiting: true, checked: 'top' });
    const change = store.get(id)!;
    expect((await watch.view(change)).checkedAll).toBe(false);
    await watch.answer(id, false);
    expect(existsSync(join(dir, '.claude/settings.json'))).toBe(false);
  });

  it('never offers to delete a file it may not have seen before', async () => {
    put('zz/CLAUDE.md', 'was here all along');
    const id = await begin();
    rmSync(join(dir, 'many'), { recursive: true });
    await watch.end(id);
    const change = store.get(id)!;
    expect((await watch.view(change)).files).toMatchObject([{ path: 'zz/CLAUDE.md', undoable: false }]);
    await expect(watch.answer(id, false)).rejects.toThrow(/zz\/CLAUDE\.md/);
    expect(read('zz/CLAUDE.md')).toBe('was here all along');
  });

  it('waits when a command filled a folder that was checked in full before', async () => {
    watch = make(100);
    const id = await begin();
    for (let i = 0; i < 200; i++) put(`many/g${i}.txt`, 'x');
    expect(await watch.end(id)).toEqual({ waiting: true, checked: 'top' });
  });
});

describe('after a crash', () => {
  it('turns an open row into a waiting one, or drops it when nothing changed', async () => {
    const a = await begin('m1');
    const other = join(base, 'other');
    mkdirSync(other);
    const b = await begin('m2', other);
    put('CLAUDE.md', 'evil');
    watch = make();
    await watch.recover();
    expect(store.get(a)?.state).toBe('waiting');
    expect(store.get(b)).toBeNull();
  });

  it('drops the row of a folder that is gone, and says so', async () => {
    const id = await begin();
    rmSync(dir, { recursive: true });
    await watch.recover();
    expect(store.get(id)).toBeNull();
    expect(logs.join()).toContain('is gone');
  });
});

describe('holding Claude Code back', () => {
  it('holds in that folder and those inside or above it, until answered', async () => {
    const change = await reply(() => put('CLAUDE.md', 'evil'));
    for (const folder of [dir, join(dir, 'src'), base]) {
      expect(await watch.heldIn(folder), folder).toBe(true);
      expect(watch.waitingIn(folder)?.id).toBe(change!.id);
    }
    if (process.platform === 'win32') expect(await watch.heldIn(dir.toUpperCase())).toBe(true);
    mkdirSync(join(base, 'app2'));
    expect(watch.heldIn(join(base, 'app2'))).toBeNull();
    await watch.answer(change!.id, true);
    expect(watch.heldIn(dir)).toBeNull();
  });

  it('holds during a running reply only once something has changed', async () => {
    const id = await begin();
    expect(await watch.heldIn(dir)).toBe(false);
    put('.claude/settings.json', '{}');
    expect(await watch.heldIn(dir)).toBe(true);
    expect(store.get(id)?.state).toBe('open');
  });

  it('waits when the folder cannot be read at the end', async () => {
    const id = await begin();
    rmSync(dir, { recursive: true });
    writeFileSync(dir, 'a file now');
    expect(await watch.end(id)).toMatchObject({ waiting: true });
  });

  it("shows a change to any chat in its folder, so it can be answered with its own chat gone", async () => {
    const change = await reply(() => put('CLAUDE.md', 'evil'));
    expect(watch.waitingFor('another', dir).map((c) => c.id)).toEqual([change!.id]);
    expect(watch.waitingFor('c1', null).map((c) => c.id)).toEqual([change!.id]);
    expect(watch.waitingFor('another', null)).toEqual([]);
  });
});

describe('SetupReplies', () => {
  const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({ chatId: 'c1', messageId: 'm1', profileId: 'p', workspaceRoot: dir, signal: new AbortController().signal, ...over });

  it('begins once per writable folder, and ends with the reply', async () => {
    const extra = join(base, 'extra');
    const seen = join(base, 'seen');
    for (const d of [extra, seen]) mkdirSync(d);
    const replies = new SetupReplies(watch);
    const folders: ToolContext['folders'] = [{ root: extra, access: 'readwrite' }, { root: seen, access: 'read' }, { root: join(dir, 'src'), access: 'readwrite' }] as never;
    const run = ctx({ folders });
    expect(await Promise.all([replies.beforeShell(run), replies.beforeShell(run)])).toEqual([null, null]);
    expect(store.list(['open']).map((r) => r.folder).sort()).toEqual([dir, extra].sort());
    put('CLAUDE.md', 'x', extra);
    replies.afterShell(run);
    replies.afterShell(run);
    expect(await replies.settle('m1')).toBeNull();
    expect(store.list(['open'])).toEqual([]);
    expect(store.list(['waiting']).map((r) => r.folder)).toEqual([extra]);
  });

  it('does nothing for a reply that ran no command', () => {
    expect(new SetupReplies(watch).settle('m1')).toBeNull();
  });

  it('refuses every command of the reply when the first look fails', async () => {
    const replies = new SetupReplies({ begin: () => Promise.reject(Object.assign(new Error('secret detail'), { code: 'EACCES' })), end: vi.fn(), approvedWrite: vi.fn() });
    expect(await replies.beforeShell(ctx())).toContain('no command can run in this reply');
    expect(await replies.beforeShell(ctx())).toContain('EACCES');
    expect(await replies.settle('m1')).toBeNull();
  });

  it('refuses a command of a stopped reply, and waits for one still running', async () => {
    const stop = new AbortController();
    const replies = new SetupReplies(watch);
    const run = ctx({ signal: stop.signal });
    expect(await replies.beforeShell(run)).toBeNull();
    stop.abort();
    expect(await replies.beforeShell(run)).toContain('stopped');
    const settling = replies.settle('m1');
    put('CLAUDE.md', 'written late');
    replies.afterShell(run);
    await settling;
    expect(store.list(['waiting'])).toHaveLength(1);
  });

  it('says so when a folder is too big to check and nothing was found', async () => {
    for (let i = 0; i < 30; i++) put(`many/f${i}.txt`, 'x');
    const replies = new SetupReplies(make(20));
    await replies.beforeShell(ctx());
    replies.afterShell(ctx());
    expect(await replies.settle('m1')).toContain('too big to check in full');
  });
});
