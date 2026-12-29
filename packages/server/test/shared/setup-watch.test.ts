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
/** Answers with the version of the change as it is now stored, as a card showing it would. */
const answer = async (id: string, keep: boolean) => watch.answer(id, keep, (await watch.view(store.get(id)!)).version);
const AGAIN = 'These files changed again. Look at them once more.';
const UNCHECKED = "Undone, but OtherBench couldn't check everything in this folder";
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

  it('looks in subfolders, but not in .git, node_modules, dist, target, notes or scratch', async () => {
    const change = await reply(() => {
      put('packages/a/AGENTS.md', 'x');
      put('packages/a/.claude/commands/x.md', 'x');
      put('.agents/skills/x/SKILL.md', 'x');
      for (const skipped of ['.git', 'node_modules/p', 'dist', 'target', '.claude/scratch', '.claude/private']) put(`${skipped}/CLAUDE.md`, 'x');
      put('.claude/memory/note.md', 'x');
      put('.agents/memory/note.md', 'x');
    });
    expect(paths(change)).toEqual(['.agents/skills/x/SKILL.md', 'packages/a/.claude/commands/x.md', 'packages/a/AGENTS.md']);
  });

  it('looks at the setup files of each worktree in the folder, but not in the folders below one', async () => {
    for (const tree of ['.claude/worktrees/w', '.codex/worktrees/w']) put(`${tree}/CLAUDE.md`, 'kind');
    const change = await reply(() => {
      for (const tree of ['.claude/worktrees/w', '.codex/worktrees/w', '.claude/worktrees/new']) {
        for (const file of ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md', 'CLAUDE.local.md', '.mcp.json', '.claude/settings.json', '.codex/config.toml', '.agents/skills/x/SKILL.md']) put(`${tree}/${file}`, 'x');
        for (const other of ['src/a.ts', 'src/CLAUDE.md', 'node_modules/p/CLAUDE.md', 'dist/CLAUDE.md', '.git/CLAUDE.md', '.claude/scratch/CLAUDE.md']) put(`${tree}/${other}`, 'x');
      }
    });
    expect(change?.files).toHaveLength(24);
    expect(paths(change)!.filter((p) => p.includes('src') || p.includes('scratch') || p.includes('dist') || p.includes('node_modules') || p.includes('.git/'))).toEqual([]);
    expect((await watch.view(change!)).files.find((f) => f.path === '.claude/worktrees/w/CLAUDE.md')).toMatchObject({ kind: 'changed', before: 'kind', undoable: true });
    // A Claude chat whose folder is that worktree is held.
    expect(await watch.heldIn(join(dir, '.claude', 'worktrees', 'w'))).toBe(true);
    await answer(change!.id, false);
    expect(read('.claude/worktrees/w/CLAUDE.md')).toBe('kind');
    expect(existsSync(join(dir, '.codex/worktrees/w/AGENTS.md'))).toBe(false);
  });

  it('counts the files of worktrees against the same limit', async () => {
    for (let i = 0; i < 30; i++) put(`.claude/worktrees/w/f${i}.txt`, 'x');
    watch = make(20);
    // The top itself was done first.
    expect(store.get(await begin())?.checked).toBe('top');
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
    await expect(answer(change!.id, false)).rejects.toThrow(/data\.bin/);
    expect(store.get(change!.id)?.state).toBe('waiting');
    await answer(change!.id, true);
    expect(store.get(change!.id)).toMatchObject({ state: 'kept', files: [] });
  });

  it('notices a hard link put in place of a setup file, and undoes it without writing through it', async () => {
    put('outside.txt', 'theirs', base);
    const change = await reply(() => {
      rmSync(join(dir, 'CLAUDE.md'));
      linkSync(join(base, 'outside.txt'), join(dir, 'CLAUDE.md'));
    });
    expect(paths(change)).toEqual(['CLAUDE.md']);
    await answer(change!.id, false);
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
    await answer(change!.id, false);
    expect(existsSync(join(dir, '.claude'))).toBe(false);
    expect(existsSync(join(base, 'other', 'commands', 'x.md'))).toBe(true);
  });

  it('watches what a setup folder linked inside the folder leads to, but never takes that for new when only the link is', async () => {
    put('shared/one.md', 'one');
    mkdirSync(join(dir, '.claude'));
    link(join(dir, 'shared'), '.claude/commands');
    const planted = await reply(() => put('shared/two.md', 'two'));
    expect(paths(planted)).toEqual(['shared/two.md']);
    await answer(planted!.id, true);
    const linked = await reply(() => link(join(dir, 'src'), '.claude/agents'));
    expect(paths(linked)).toEqual(['.claude/agents']);
  });

  it('undo never deletes files that were there before and are only now reached through a link', async () => {
    put('v1/one.md', 'one');
    put('v2/two.md', 'mine all along');
    mkdirSync(join(dir, '.claude'));
    link(join(dir, 'v1'), 'live');
    link(join(dir, 'live'), '.claude/commands');
    const change = await reply(() => {
      rmSync(join(dir, 'live'));
      link(join(dir, 'v2'), 'live');
    });
    // The link that was pointed elsewhere is the change, with where it led and leads.
    const { files } = await watch.view(change!);
    expect(files).toMatchObject([{ path: 'live', kind: 'changed', undoable: false }]);
    expect(files[0]!.note).toContain(join(dir, 'v1'));
    expect(files[0]!.note).toContain(join(dir, 'v2'));
    expect(files[0]!.note).toContain('can be kept but not undone');
    await expect(answer(change!.id, false)).rejects.toThrow();
    expect(read('v2/two.md')).toBe('mine all along');
    expect(read('v1/one.md')).toBe('one');
    await answer(change!.id, true);
    expect(store.get(change!.id)?.state).toBe('kept');
  });

  it('a file first seen through a link can be kept but not undone, whatever its name', async () => {
    mkdirSync(join(dir, 'dist'));
    mkdirSync(join(dir, '.claude'));
    link(join(dir, 'dist'), '.claude/commands');
    const change = await reply(() => {
      put('dist/new.md', 'x');
      // A setup file by its name, but no scan goes into dist by itself.
      put('dist/CLAUDE.md', 'x');
    });
    const { files } = await watch.view(change!);
    expect(files.map((f) => [f.path, f.undoable])).toEqual([['dist/CLAUDE.md', false], ['dist/new.md', false]]);
    expect(files[0]!.note).toContain('can be kept but not undone');
    await expect(answer(change!.id, false)).rejects.toThrow(/dist\/new\.md/);
    expect(read('dist/new.md')).toBe('x');
    expect(read('dist/CLAUDE.md')).toBe('x');
  });

  it('a file in a setup folder another setup folder links to can still be undone', async () => {
    put('.agents/skills/a/SKILL.md', 'a');
    mkdirSync(join(dir, '.claude'));
    link(join(dir, '.agents', 'skills'), '.claude/skills');
    const change = await reply(() => put('.agents/skills/b/SKILL.md', 'b'));
    expect((await watch.view(change!)).files).toMatchObject([{ path: '.agents/skills/b/SKILL.md', undoable: true }]);
    await answer(change!.id, false);
    expect(existsSync(join(dir, '.agents/skills/b/SKILL.md'))).toBe(false);
  });

  it('says where a new link leads', async () => {
    const change = await reply(() => link(join(dir, 'src'), '.claude'));
    expect((await watch.view(change!)).files[0]!.note).toContain(`This is now a link to ${join(dir, 'src')}`);
  });

  it('does not say everything was checked when a setup link leads out of the folder', async () => {
    mkdirSync(join(base, 'other'));
    mkdirSync(join(dir, '.claude'));
    link(join(base, 'other'), '.claude/skills');
    const id = await begin();
    put('sub/AGENTS.md', 'x');
    expect(await watch.end(id)).toEqual({ waiting: true, checked: 'links' });
    const view = await watch.view(store.get(id)!);
    expect(view.checkedAll).toBe(false);
    // The rest of the folder was looked at, so what is new there can still be undone.
    expect(view.files).toMatchObject([{ path: 'sub/AGENTS.md', undoable: true }]);
  });

  it('undo puts back a setup folder a command swapped for a link', async () => {
    put('.claude/settings.json', '{"mine":1}');
    put('settings.json', '{"evil":1}', join(base, 'other'));
    const change = await reply(() => {
      rmSync(join(dir, '.claude'), { recursive: true });
      link(join(base, 'other'), '.claude');
    });
    expect(paths(change)).toEqual(['.claude', '.claude/settings.json']);
    await answer(change!.id, false);
    expect(read('.claude/settings.json')).toBe('{"mine":1}');
    expect(readFileSync(join(base, 'other', 'settings.json'), 'utf8')).toBe('{"evil":1}');
  });

  it('undo does not write through a folder that became a link', async () => {
    put('.claude/settings.json', '{}');
    const change = await reply(() => put('.claude/settings.json', '{"evil":1}'));
    renameSync(join(dir, '.claude'), join(base, 'moved'));
    link(join(base, 'moved'), '.claude');
    await expect(answer(change!.id, false)).rejects.toThrow(/settings\.json/);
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
    await answer(change!.id, false);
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
    await answer(change!.id, false);
    expect(read('CLAUDE.md')).toBe('be kind\r\n');
    expect(read('.claude/settings.json')).toBe('{"a":1}\n');
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
    expect(store.get(change!.id)).toMatchObject({ state: 'undone', files: [] });
    await expect(answer(change!.id, true)).rejects.toThrow(/already/);
  });

  it.each([
    ['too long to show', Buffer.alloc(256 * 1024 + 1, 'a')],
    ['not text', Buffer.from([0, 1, 2])],
  ])('offers none for a deleted file that is %s, and refuses it', async (_name, bytes) => {
    put('.claude/skills/x/data.bin', bytes);
    const change = await reply(() => rmSync(join(dir, '.claude/skills/x/data.bin')));
    const view = await watch.view(change!);
    expect(view.files).toMatchObject([{ kind: 'deleted', undoable: false, note: "This file isn't text or is too long to show, so it can be kept but can't be put back from here." }]);
    await expect(watch.answer(change!.id, false, view.version)).rejects.toThrow("Couldn't be undone: .claude/skills/x/data.bin.");
    expect(existsSync(join(dir, '.claude/skills/x/data.bin'))).toBe(false);
    expect(store.get(change!.id)?.state).toBe('waiting');
    await answer(change!.id, true);
    expect(store.get(change!.id)?.state).toBe('kept');
  });

  it.each([
    ['too long to show', Buffer.alloc(256 * 1024 + 1, 'a')],
    ['not text', Buffer.from([0, 1, 2])],
  ])('offers none for a changed file whose old content is %s, and refuses it', async (_name, bytes) => {
    put('.claude/skills/x/data.bin', bytes);
    const change = await reply(() => put('.claude/skills/x/data.bin', 'planted'));
    const view = await watch.view(change!);
    expect(view.files).toMatchObject([{ kind: 'changed', undoable: false, before: null, note: "What this file held before isn't text or is too long to show, so the change can be kept but not undone." }]);
    await expect(watch.answer(change!.id, false, view.version)).rejects.toThrow("Couldn't be undone: .claude/skills/x/data.bin.");
    expect(read('.claude/skills/x/data.bin')).toBe('planted');
    await answer(change!.id, true);
    expect(store.get(change!.id)?.state).toBe('kept');
  });

  it('gives the card the old text it would put back when only the new content cannot be shown', async () => {
    mkdirSync(join(base, 'other'));
    for (const [act, note] of [
      [() => put('CLAUDE.md', Buffer.from([0, 1, 2])), /isn't text/],
      [() => (rmSync(join(dir, 'CLAUDE.md')), symlinkSync(join(base, 'other'), join(dir, 'CLAUDE.md'), 'junction')), /now a link/],
    ] as const) {
      const change = await reply(act);
      expect((await watch.view(change!)).files).toMatchObject([{ kind: 'changed', undoable: true, before: 'be kind\r\n', after: null, note: expect.stringMatching(note) }]);
      await answer(change!.id, false);
      expect(read('CLAUDE.md')).toBe('be kind\r\n');
    }
  });

  it('leaves a file changed again since, says which, and still undoes the others', async () => {
    const change = await reply(() => {
      put('CLAUDE.md', 'evil');
      put('.mcp.json', 'evil');
    });
    put('CLAUDE.md', 'mine now');
    await expect(answer(change!.id, false)).rejects.toThrow('Changed again since, so not undone: CLAUDE.md.');
    expect(read('CLAUDE.md')).toBe('mine now');
    expect(read('.mcp.json')).toBe('{"mcpServers":{}}');
    expect(store.get(change!.id)).toMatchObject({ state: 'waiting', files: [{ path: 'CLAUDE.md' }] });
  });

  it('does not delete a created file that has changed since', async () => {
    const change = await reply(() => put('AGENTS.md', 'planted'));
    put('AGENTS.md', 'mine now');
    await expect(answer(change!.id, false)).rejects.toThrow(/AGENTS\.md/);
    expect(read('AGENTS.md')).toBe('mine now');
  });

  it('is no change of its own in another one waiting there, and Undo of that one does not bring it back', async () => {
    const first = await reply(() => put('CLAUDE.md', 'evil'));
    const second = await reply(() => put('AGENTS.md', 'planted'));
    // What the second did came after the first card was made, so that one shows it too.
    await expect(answer(first!.id, false)).rejects.toThrow(AGAIN);
    expect(paths(store.get(first!.id))).toEqual(['AGENTS.md']);
    await answer(second!.id, false);
    expect(store.get(second!.id)?.state).toBe('undone');
    // Nothing it showed is different any more, so it is over too.
    expect(store.get(first!.id)).toBeNull();
    expect(read('CLAUDE.md')).toBe('be kind\r\n');
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
  });

  it('is no surprise to another reply still running there', async () => {
    const change = await reply(() => put('CLAUDE.md', 'evil'));
    const other = await begin('m2');
    await answer(change!.id, false);
    await watch.end(other);
    expect(store.get(other)).toBeNull();
  });
});

describe('several changes to one file', () => {
  const FILE = 'sub/.claude/settings.json';
  const now = () => (existsSync(join(dir, FILE)) ? read(FILE) : null);
  /** As pressing the card's button until it is gone: the first press may be refused and show the file as it is now. */
  const press = async (id: string, keep: boolean) => {
    for (let i = 0; i < 3 && store.get(id)?.state === 'waiting'; i++) await answer(id, keep).catch(() => {});
  };
  const orders = (ids: number[]): number[][] => (ids.length < 2 ? [ids] : ids.flatMap((id) => orders(ids.filter((other) => other !== id)).map((rest) => [id, ...rest])));

  /** One reply per folder, each of which changes the file to PLANTED<n>. */
  async function plant(folders: string[], overlapping: boolean): Promise<string[]> {
    const ids: string[] = [];
    for (const [i, folder] of folders.entries()) {
      ids.push(await begin(`m${i + 1}`, join(dir, folder)));
      put(FILE, `PLANTED${i + 1}`);
      if (!overlapping) await watch.end(ids[i]!);
    }
    if (overlapping) for (const id of ids) await watch.end(id);
    expect(ids.map((id) => store.get(id)?.state)).toEqual(ids.map(() => 'waiting'));
    return ids;
  }

  const shapes: [string, string[]][] = [
    ['two in one folder', ['', '']],
    ['the later one on a folder inside', ['', 'sub']],
    ['the later one on the folder around', ['sub', '']],
    ['three in one folder', ['', '', '']],
    ['three, nested', ['sub', '', 'sub']],
  ];
  const cases = shapes.flatMap(([name, folders]) => ['mine', null].flatMap((original) => [true, false].map((overlapping) => ({ name, folders, original, overlapping }))));

  it.each(cases)('undone in any order, it ends as it was: $name, original $original, overlapping $overlapping', async ({ folders, original, overlapping }) => {
    for (const order of orders(folders.map((_, i) => i))) {
      rmSync(join(dir, 'sub'), { recursive: true, force: true });
      mkdirSync(join(dir, 'sub'));
      if (original !== null) put(FILE, original);
      const ids = await plant(folders, overlapping);
      for (const i of order) {
        await press(ids[i]!, false);
        // Claude Code may start only once nothing planted is left.
        if (now() !== original) expect(await watch.heldIn(join(dir, 'sub')), `${order}`).toBe(true);
      }
      expect(now(), `${order}`).toBe(original);
      expect(watch.heldIn(join(dir, 'sub')), `${order}`).toBeNull();
    }
  });

  it('undoing the first ends the second, which has nothing left to show', async () => {
    const [first, second] = await plant(['', ''], true);
    await answer(first!, false);
    expect(store.get(first!)?.state).toBe('undone');
    expect(store.get(second!)).toBeNull();
  });

  it('undoing the first leaves the second waiting on what else it changed', async () => {
    const first = await begin('m1');
    put(FILE, 'PLANTED1');
    const second = await begin('m2', join(dir, 'sub'));
    put(FILE, 'PLANTED2');
    await watch.end(first);
    put('sub/CLAUDE.md', 'evil');
    await watch.end(second);
    await press(first, false);
    // The first shows it too by then, and undoes it.
    expect(existsSync(join(dir, 'sub/CLAUDE.md'))).toBe(false);
    expect(store.get(second)).toBeNull();
  });

  it('undoing the later one leaves the earlier one as it was, still showing the file', async () => {
    const [first, second] = await plant(['', ''], true);
    const before = store.get(first!);
    await answer(second!, false);
    expect(now()).toBe('PLANTED1');
    expect(store.get(first!)).toEqual(before);
    await expect(answer(first!, false)).rejects.toThrow('Changed again since');
    expect((await watch.view(store.get(first!)!)).files).toMatchObject([{ path: FILE, kind: 'created', after: 'PLANTED1' }]);
    await answer(first!, false);
    expect(now()).toBeNull();
  });

  it('undoing the later one does not hide an earlier change from a reply still running', async () => {
    put(FILE, 'mine');
    const running = await begin('m1');
    put(FILE, 'PLANTED1');
    const later = await reply(() => put(FILE, 'PLANTED2'));
    await answer(later!.id, false);
    await watch.end(running);
    expect((await watch.view(store.get(running)!)).files).toMatchObject([{ path: FILE, before: 'mine', after: 'PLANTED1' }]);
  });

  it('undoing the first counts for a later reply still running, also when the file was already as it had been', async () => {
    const first = await begin('m1');
    put(FILE, 'PLANTED1');
    const running = await begin('m2');
    await watch.end(first);
    rmSync(join(dir, FILE));
    await answer(first, false);
    await watch.end(running);
    expect(store.get(running)).toBeNull();
  });

  it('undoing one while another reply takes its first look counts for that one', async () => {
    const first = await reply(() => put(FILE, 'PLANTED1'));
    let looked = () => {};
    const undone = new Promise<void>((resolve) => (looked = resolve));
    // Its look has read the planted file; the undo is done before the row is stored.
    const inside = watch as unknown as { scan: (folder: string) => Promise<unknown> };
    const real = inside.scan.bind(watch);
    let read = () => {};
    const wasRead = new Promise<void>((resolve) => (read = resolve));
    vi.spyOn(inside, 'scan').mockImplementationOnce(async (folder) => {
      const result = await real(folder);
      read();
      await undone;
      return result;
    });
    const beginning = begin('m2');
    await wasRead;
    await answer(first!.id, false);
    looked();
    const id = await beginning;
    await watch.end(id);
    expect(store.get(id)).toBeNull();
    expect(now()).toBeNull();
  });

  it('an Undo while a later reply is being ended does not leave the planted file as its "before"', async () => {
    const first = await begin('m1');
    put(FILE, 'PLANTED1');
    const second = await begin('m2');
    put(FILE, 'PLANTED2');
    await watch.end(first);
    const inside = watch as unknown as { look: (row: SetupChange) => Promise<unknown> };
    const real = inside.look.bind(watch);
    let letItStore = () => {};
    const mayStore = new Promise<void>((resolve) => (letItStore = resolve));
    let looked = () => {};
    const hasLooked = new Promise<void>((resolve) => (looked = resolve));
    vi.spyOn(inside, 'look').mockImplementationOnce(async (row) => {
      const result = await real(row);
      looked();
      await mayStore;
      return result;
    });
    const ending = watch.end(second);
    await hasLooked;
    const undoing = answer(first, false);
    // Time for the Undo to get in between, if it could.
    await Promise.race([undoing, new Promise((resolve) => setTimeout(resolve, 200))]);
    letItStore();
    await Promise.all([ending, undoing]);
    await press(second, false);
    expect(now()).toBeNull();
    expect(watch.heldIn(dir)).toBeNull();
  });

  it('two Undos at the same moment do not bring it back', async () => {
    const [first, second] = await plant(['', ''], true);
    await Promise.allSettled([answer(first!, false), answer(second!, false)]);
    await press(first!, false);
    await press(second!, false);
    expect(now()).toBeNull();
    expect(watch.heldIn(dir)).toBeNull();
  });

  it('Keep on the later one, then Undo on the first, puts back what was there first', async () => {
    const [first, second] = await plant(['', ''], true);
    await answer(second!, true);
    expect(await watch.heldIn(dir)).toBe(true);
    await answer(first!, false);
    expect(now()).toBeNull();
    expect(watch.heldIn(dir)).toBeNull();
  });

  it('Keep on the first, then Undo on the later one, puts back what its own card showed', async () => {
    const [first, second] = await plant(['', ''], true);
    await answer(first!, true);
    expect(await watch.heldIn(dir)).toBe(true);
    expect((await watch.view(store.get(second!)!)).files).toMatchObject([{ before: 'PLANTED1', after: 'PLANTED2' }]);
    await answer(second!, false);
    expect(now()).toBe('PLANTED1');
  });

  it('a file the card showed that is gone now has changed again', async () => {
    put(FILE, 'mine');
    const change = await reply(() => put(FILE, 'PLANTED1'));
    rmSync(join(dir, FILE));
    await expect(answer(change!.id, false)).rejects.toThrow(`Changed again since, so not undone: ${FILE}.`);
    expect(now()).toBeNull();
    expect((await watch.view(store.get(change!.id)!)).files).toMatchObject([{ path: FILE, kind: 'deleted', before: 'mine' }]);
    await answer(change!.id, false);
    expect(now()).toBe('mine');
  });

  it('an approved edit on top of an earlier change does not hide it, in any reply that saw it made', async () => {
    put(FILE, 'mine');
    const first = await begin('m1');
    put(FILE, 'PLANTED1');
    const second = await begin('m2');
    put(FILE, 'PLANTED1 and approved');
    watch.approvedWrite({ path: join(dir, FILE), from: Buffer.from('PLANTED1'), bytes: Buffer.from('PLANTED1 and approved') });
    await watch.end(first);
    await watch.end(second);
    expect((await watch.view(store.get(first)!)).files).toMatchObject([{ before: 'mine', after: 'PLANTED1 and approved' }]);
    expect(store.get(second)).toBeNull();
    // Nor does one made while the card waits.
    put(FILE, 'PLANTED1 and more');
    watch.approvedWrite({ path: join(dir, FILE), from: Buffer.from('PLANTED1 and approved'), bytes: Buffer.from('PLANTED1 and more') });
    await press(first, false);
    expect(now()).toBe('mine');
  });
});

describe('folders that wait for each other', () => {
  /** Makes every scan of `folder` wait until the returned function is called. */
  function stall(folder: string): () => void {
    const inside = watch as unknown as { scan: (folder: string, ...rest: unknown[]) => Promise<unknown> };
    const real = inside.scan.bind(watch);
    let go = () => {};
    const gone = new Promise<void>((resolve) => (go = resolve));
    vi.spyOn(inside, 'scan').mockImplementation(async (at, ...rest) => {
      if (at === folder) await gone;
      return real(at, ...rest);
    });
    return go;
  }
  const soon = <T>(work: Promise<T>) => Promise.race([work, new Promise<'stuck'>((resolve) => setTimeout(resolve, 1500, 'stuck'))]);
  const folder = (name: string) => {
    const path = join(dir, name);
    put('CLAUDE.md', 'kind', path);
    return path;
  };

  it('a stalled folder holds up neither the end nor the answers of one beside it, even with their parent waiting', async () => {
    const [slow, other] = [folder('slow'), folder('other')];
    const ids = [await begin('m1', slow), await begin('m2', dir), await begin('m3', other)] as const;
    for (const at of [slow, other]) put('CLAUDE.md', 'evil', at);
    const go = stall(slow);
    const ending = [watch.end(ids[0]), watch.end(ids[1])];
    expect(await soon(watch.end(ids[2]))).toEqual({ waiting: true, checked: 'all' });
    expect(await soon(answer(ids[2], true))).toBeUndefined();
    expect(store.get(ids[2])?.state).toBe('kept');
    expect(store.get(ids[0])?.state).toBe('open');
    go();
    expect(await Promise.all(ending)).toEqual([{ waiting: true, checked: 'all' }, { waiting: true, checked: 'all' }]);
  });

  it('nested folders still take turns, and none waits for ever', async () => {
    const [sub, deep] = [folder('sub'), folder('sub/deep')];
    const ids = [await begin('m1', dir), await begin('m2', sub), await begin('m3', deep)] as const;
    put('CLAUDE.md', 'evil', deep);
    const go = stall(dir);
    const ending = ids.map((id) => watch.end(id));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ids.map((id) => store.get(id)?.state)).toEqual(['open', 'open', 'open']);
    go();
    await Promise.all(ending);
    // Answers from the inside out and back, all at once: each also ends what the others list.
    await Promise.allSettled([ids[2], ids[0], ids[1]].map((id) => answer(id, false)));
    expect(read('sub/deep/CLAUDE.md')).toBe('kind');
    expect(watch.heldIn(dir)).toBeNull();
  });
});

describe('an answer counts only for what the card showed', () => {
  it('Keep is refused, and shows the new state, when a listed file changed again', async () => {
    const change = await reply(() => put('CLAUDE.md', 'evil'));
    put('CLAUDE.md', 'more evil');
    changed.mockClear();
    await expect(answer(change!.id, true)).rejects.toThrow(AGAIN);
    expect(changed).toHaveBeenCalled();
    const again = store.get(change!.id)!;
    expect(again.state).toBe('waiting');
    expect((await watch.view(again)).files).toMatchObject([{ path: 'CLAUDE.md', before: 'be kind\r\n', after: 'more evil' }]);
    await answer(change!.id, true);
    expect(store.get(change!.id)?.state).toBe('kept');
  });

  it('Keep is refused when another setup file changed since, new or known', async () => {
    const change = await reply(() => put('CLAUDE.md', 'evil'));
    put('.claude/settings.json', '{"hooks":{}}');
    put('.mcp.json', 'evil');
    await expect(answer(change!.id, true)).rejects.toThrow(AGAIN);
    expect(paths(store.get(change!.id))).toEqual(['.claude/settings.json', '.mcp.json', 'CLAUDE.md']);
    await answer(change!.id, false);
    expect(read('.mcp.json')).toBe('{"mcpServers":{}}');
    expect(existsSync(join(dir, '.claude/settings.json'))).toBe(false);
  });

  it('refuses an old or missing version, for Keep and Undo', async () => {
    const change = await reply(() => put('CLAUDE.md', 'evil'));
    const { version } = await watch.view(change!);
    put('.mcp.json', 'evil');
    await expect(watch.answer(change!.id, true, version)).rejects.toThrow(AGAIN);
    for (const old of [version, '', undefined as never]) for (const keep of [true, false]) await expect(watch.answer(change!.id, keep, old)).rejects.toThrow(AGAIN);
    expect(store.get(change!.id)?.state).toBe('waiting');
    expect(read('CLAUDE.md')).toBe('evil');
  });

  it('Undo keeps waiting on a setup file changed since that the card did not show', async () => {
    const change = await reply(() => put('CLAUDE.md', 'evil'));
    put('AGENTS.md', 'planted late');
    await expect(answer(change!.id, false)).rejects.toThrow(AGAIN);
    expect(read('CLAUDE.md')).toBe('be kind\r\n');
    expect(paths(store.get(change!.id))).toEqual(['AGENTS.md']);
    await answer(change!.id, false);
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
  });

  it('Keep ends it when everything is back as it was', async () => {
    const change = await reply(() => put('CLAUDE.md', 'evil'));
    put('CLAUDE.md', 'be kind\r\n');
    await answer(change!.id, true);
    expect(store.get(change!.id)?.state).toBe('kept');
  });

  it('a folder that could not be read can be kept, and shows its files once it can be read again', async () => {
    const id = await begin();
    renameSync(dir, join(base, 'away'));
    writeFileSync(dir, 'a file now');
    await watch.end(id);
    rmSync(dir);
    renameSync(join(base, 'away'), dir);
    put('CLAUDE.md', 'evil');
    await expect(answer(id, true)).rejects.toThrow(AGAIN);
    expect((await watch.view(store.get(id)!)).files).toMatchObject([{ path: 'CLAUDE.md', before: 'be kind\r\n', after: 'evil' }]);
    rmSync(dir, { recursive: true });
    writeFileSync(dir, 'a file again');
    await expect(answer(id, true)).rejects.toThrow(AGAIN);
    await answer(id, true);
    expect(store.get(id)?.state).toBe('kept');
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
    await expect(answer(id, false)).rejects.toThrow(UNCHECKED);
    expect(existsSync(join(dir, '.claude/settings.json'))).toBe(false);
  });

  it("stays when undoing another card leaves nothing on its own, as it couldn't check everything", async () => {
    watch = make(40);
    put('sub/a.txt', 'x');
    const first = await begin('m1', join(dir, 'sub'));
    put('sub/.claude/settings.json', 'PLANTED1');
    await watch.end(first);
    const second = await begin('m2');
    expect(store.get(second)?.checked).toBe('all');
    put('sub/.claude/settings.json', 'PLANTED2');
    for (let i = 0; i < 60; i++) put(`many/g${i}.txt`, 'x');
    put('zzz/.claude/settings.json', '{"hooks":{}}');
    expect(await watch.end(second)).toEqual({ waiting: true, checked: 'top' });
    // Refused once, since the second changed the file after this card was made.
    await expect(answer(first, false)).rejects.toThrow('Changed again since');
    await answer(first, false);
    expect(existsSync(join(dir, 'sub/.claude/settings.json'))).toBe(false);

    const left = store.get(second)!;
    expect(left).toMatchObject({ state: 'waiting', checked: 'top', files: [] });
    expect((await watch.view(left)).checkedAll).toBe(false);
    for (const folder of [dir, join(dir, 'zzz')]) expect(await watch.heldIn(folder)).toBe(true);
    await answer(second, true);
    expect(watch.heldIn(dir)).toBeNull();
  });

  it('stays after its own Undo too, until it is kept', async () => {
    watch = make(40);
    const id = await begin();
    put('CLAUDE.md', 'evil');
    for (let i = 0; i < 60; i++) put(`many/g${i}.txt`, 'x');
    put('zzz/.claude/settings.json', '{"hooks":{}}');
    await watch.end(id);
    await expect(answer(id, false)).rejects.toThrow(UNCHECKED);
    expect(read('CLAUDE.md')).toBe('be kind\r\n');
    expect(store.get(id)).toMatchObject({ state: 'waiting', checked: 'top', files: [] });
    expect(await watch.heldIn(join(dir, 'zzz'))).toBe(true);
    await answer(id, true);
    expect(store.get(id)?.state).toBe('kept');
  });

  it('never offers to delete a file it may not have seen before', async () => {
    put('zz/CLAUDE.md', 'was here all along');
    const id = await begin();
    rmSync(join(dir, 'many'), { recursive: true });
    await watch.end(id);
    const change = store.get(id)!;
    expect((await watch.view(change)).files).toMatchObject([{ path: 'zz/CLAUDE.md', undoable: false }]);
    await expect(answer(id, false)).rejects.toThrow(/zz\/CLAUDE\.md/);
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

describe('a folder that is not there at start', () => {
  it('keeps the row of one whose drive is not there yet, holds nothing else for it, and looks again once it is', async () => {
    const drive = join(base, 'drive');
    const folder = join(drive, 'app');
    put('CLAUDE.md', 'kind', folder);
    const id = await begin('m1', folder);
    renameSync(drive, join(base, 'unplugged'));
    watch = make();
    await watch.recover();
    expect(store.get(id)?.state).toBe('open');
    expect((await watch.heldIn(dir)) ?? false).toBe(false);
    expect((await watch.heldIn(base)) ?? false).toBe(false);
    expect(await watch.runningFor('c1', base)).toEqual([]);
    renameSync(join(base, 'unplugged'), drive);
    put('CLAUDE.md', 'evil', folder);
    expect(await watch.heldIn(folder)).toBe(true);
    // Its reply is long over, so it is there to be answered at once.
    expect(store.get(id)?.state).toBe('waiting');
    await answer(id, false);
    expect(readFileSync(join(folder, 'CLAUDE.md'), 'utf8')).toBe('kind');
  });

  it('holds only its own folder when it cannot be read', async () => {
    const other = join(base, 'other');
    mkdirSync(other);
    const id = await begin();
    rmSync(dir, { recursive: true });
    writeFileSync(dir, 'a file now');
    watch = make();
    await watch.recover();
    expect(store.get(id)?.state).toBe('waiting');
    expect(await watch.heldIn(dir)).toBe(true);
    expect(watch.heldIn(other)).toBeNull();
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
    await answer(change!.id, true);
    expect(watch.heldIn(dir)).toBeNull();
  });

  it('holds during a running reply only once something has changed', async () => {
    const id = await begin();
    expect(await watch.heldIn(dir)).toBe(false);
    put('.claude/settings.json', '{}');
    expect(await watch.heldIn(dir)).toBe(true);
    expect(store.get(id)?.state).toBe('open');
  });

  it('shows a running reply\'s change to a held chat, to be answered once that reply ends', async () => {
    const id = await begin();
    expect(await watch.runningFor('claude', dir)).toEqual([]);
    put('CLAUDE.md', 'evil');
    changed.mockClear();
    expect(await watch.heldIn(dir)).toBe(true);
    // The held chat's page reads again, or it would show no card.
    expect(changed).toHaveBeenCalledOnce();
    const [shown, ...more] = await watch.runningFor('claude', dir);
    expect(more).toEqual([]);
    const view = await watch.view(shown!);
    expect(view).toMatchObject({ id, running: true, files: [{ path: 'CLAUDE.md', after: 'evil' }] });
    expect(await watch.runningFor('claude', join(base, 'elsewhere'))).toEqual([]);
    await expect(watch.answer(id, true, view.version)).rejects.toThrow('You can answer when the reply in that chat ends.');
    expect(store.get(id)?.state).toBe('open');
    // Put back before the reply ended: the card goes again.
    put('CLAUDE.md', 'be kind\r\n');
    changed.mockClear();
    await watch.end(id);
    expect(changed).toHaveBeenCalledOnce();
    expect(await watch.runningFor('claude', dir)).toEqual([]);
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

  it('keeps watching a command that outlives the wait, without keeping the reply from ending', async () => {
    const replies = new SetupReplies(watch, 20);
    const run = ctx();
    await replies.beforeShell(run);
    await replies.beforeShell(run);
    expect(await replies.settle('m1')).toBeNull();
    expect(store.list(['open'])).toHaveLength(1);
    put('CLAUDE.md', 'written very late');
    expect(await watch.heldIn(dir)).toBe(true);
    replies.afterShell(run);
    await new Promise((r) => setTimeout(r, 50));
    expect(store.list(['open'])).toHaveLength(1);
    replies.afterShell(run);
    await vi.waitFor(() => expect(store.list(['waiting'])).toHaveLength(1));
    expect(replies.settle('m1')).toBeNull();
  });

  it('says so when a command left a program running', async () => {
    const replies = new SetupReplies(watch);
    await replies.beforeShell(ctx());
    replies.afterShell(ctx(), true);
    await replies.beforeShell(ctx());
    replies.afterShell(ctx());
    expect(await replies.settle('m1')).toBe("A program this reply started is still running. OtherBench can't tell if it changes files that set up your AIs.");
  });

  it('ends every folder even when one fails', async () => {
    const extra = join(base, 'extra');
    mkdirSync(extra);
    const ended: string[] = [];
    let n = 0;
    const replies = new SetupReplies({
      begin: async () => `r${n++}`,
      end: async (id) => {
        ended.push(id);
        if (id === 'r0') throw new Error('disk');
        return { waiting: false, checked: 'all' };
      },
      approvedWrite: vi.fn(),
    });
    const run = ctx({ folders: [{ root: extra, access: 'readwrite' }] as never });
    await replies.beforeShell(run);
    replies.afterShell(run);
    expect(await replies.settle('m1')).toContain("couldn't check the files that set up your AIs");
    expect(ended).toEqual(['r0', 'r1']);
  });

  it('ends a row whose end failed the next time it is looked at', async () => {
    const id = await begin();
    put('CLAUDE.md', 'evil');
    vi.spyOn(store, 'finish').mockImplementationOnce(() => {
      throw new Error('disk');
    });
    await expect(watch.end(id)).rejects.toThrow('disk');
    expect(await watch.heldIn(dir)).toBe(true);
    expect(store.get(id)?.state).toBe('waiting');
  });

  it('says once per chat that a setup link leads out of the folder', async () => {
    mkdirSync(join(base, 'other'));
    symlinkSync(join(base, 'other'), join(dir, '.claude'), 'junction');
    const replies = new SetupReplies(watch);
    const settle = async (chatId: string, messageId: string) => {
      const run = ctx({ chatId, messageId });
      await replies.beforeShell(run);
      replies.afterShell(run);
      return replies.settle(messageId);
    };
    expect(await settle('c1', 'm1')).toContain('leads out of it');
    expect(await settle('c1', 'm2')).toBeNull();
    expect(await settle('c2', 'm3')).toContain('leads out of it');
  });

  it('says once per chat that a folder is too big to check, when nothing was found', async () => {
    for (let i = 0; i < 30; i++) put(`many/f${i}.txt`, 'x');
    const replies = new SetupReplies(make(20));
    const settle = async (chatId: string, messageId: string) => {
      const run = ctx({ chatId, messageId });
      await replies.beforeShell(run);
      replies.afterShell(run);
      return replies.settle(messageId);
    };
    expect(await settle('c1', 'm1')).toContain('too big to check in full');
    expect(await settle('c1', 'm2')).toBeNull();
    expect(await settle('c2', 'm3')).toContain('too big to check in full');
  });
});

describe("OtherBench's own changes to setup files", () => {
  const skill = () => put('.claude/skills/a/SKILL.md', 'x');

  it('run only where nothing is watched or waiting, in, around or inside the folder', async () => {
    const id = await begin();
    const act = vi.fn(async () => {});
    for (const folder of [dir, base, join(dir, '.claude')]) expect(await watch.whileUnwatched(folder, act)).toBe(false);
    mkdirSync(join(base, 'other'));
    expect(await watch.whileUnwatched(join(base, 'other'), act)).toBe(true);
    put('CLAUDE.md', 'evil');
    await watch.end(id);
    expect(await watch.whileUnwatched(dir, act)).toBe(false);
    await answer(id, true);
    expect(await watch.whileUnwatched(dir, act)).toBe(true);
    expect(act).toHaveBeenCalledTimes(2);
  });

  it('do not run beside a first look that has begun', async () => {
    const beginning = begin();
    expect(await watch.whileUnwatched(dir, async () => skill())).toBe(false);
    await watch.end(await beginning);
    expect(store.list(['open', 'waiting'])).toEqual([]);
  });

  it('are over before a reply there is watched, so it is never blamed for them, even when they fail', async () => {
    for (const fails of [false, true]) {
      let go!: () => void;
      const change = watch.whileUnwatched(dir, async () => {
        await new Promise<void>((resolve) => (go = resolve));
        put('.claude/skills/a/SKILL.md', `${fails}`);
        if (fails) throw new Error('disk');
      });
      const beginning = begin(`m-${fails}`);
      // Another folder isn't held up.
      mkdirSync(join(base, 'other'), { recursive: true });
      await watch.end(await begin(`o-${fails}`, join(base, 'other')));
      go();
      if (fails) await expect(change).rejects.toThrow('disk');
      else expect(await change).toBe(true);
      expect(await watch.end(await beginning)).toMatchObject({ waiting: false });
    }
  });
});
