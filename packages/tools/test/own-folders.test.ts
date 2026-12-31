import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PermissionBroker } from '@otherbench/core/domain/permissions.js';
import type { ToolContext } from '@otherbench/core/ports/tool-provider.js';
import { InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import { OtherBenchToolProvider } from '../src/provider.js';

/** OtherBench's own folders, through the real provider, for a chat on any engine. */

const POLICY: ToolPolicy = { fs: 'readwrite', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate' };
const SECRET = 'hunter2';
const refused = { error: true, code: 'secret_file', message: expect.stringContaining("is in one of OtherBench's own folders, which it keeps from every AI.") as string };

/** The home folder: the data folder, a project beside it, and secrets kept in another folder of that project. */
let home: string;
let data: string;
let app: string;
let elsewhere: string;
let provider: OtherBenchToolProvider;

const put = (path: string, text = SECRET): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-own-folders-')));
  data = join(home, 'data');
  app = join(home, 'app');
  elsewhere = join(app, 'keys');
  for (const f of ['otherbench.db', 'otherbench.db-wal', 'otherbench.db.before-schema-70', 'otherbench.db.attachments/ab/abcd', 'otherbench.db.codex/homes/c/config.toml']) put(join(data, f));
  put(join(elsewhere, 'secrets.json'));
  put(join(app, 'a.txt'), `ordinary ${SECRET}`);
  put(join(data, 'job-git', 'job', 'a.txt'), 'job file');
  put(join(data, 'library', 'skills', 'tidy', 'SKILL.md'), 'be tidy');
  const store = new InMemoryStore();
  provider = new OtherBenchToolProvider(store, new PermissionBroker(store, { library: join(data, 'library') }), { listFor: () => [], refresh: async () => {}, shutdown: async () => {} }, {
    ownFolders: { folders: [data, elsewhere], always: [join(data, 'otherbench.db'), join(data, 'otherbench.db.attachments'), join(data, 'otherbench.db.codex')], library: join(data, 'library') },
  });
  provider.onApprovalEvent((e) => {
    if (e.type === 'request') provider.resolveApproval(e.request.id, { choice: 'once' });
  });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function call(name: string, args: Record<string, unknown>, workspaceRoot: string, more: Partial<ToolContext> = {}): Promise<Record<string, unknown>> {
  const tool = (await provider.listTools(POLICY)).find((t) => t.name === name)!;
  const ctx: ToolContext = { chatId: 'c', messageId: 'm', profileId: 'p', workspaceRoot, signal: new AbortController().signal, ...more };
  return (await tool.execute(args, ctx)) as Record<string, unknown>;
}

async function closed(path: string, workspaceRoot: string, more: Partial<ToolContext> = {}): Promise<void> {
  for (const [name, args] of [
    ['read_file', { path }],
    ['write_file', { path, content: 'x' }],
    ['edit_file', { path, oldString: SECRET, newString: 'x' }],
  ] as const) {
    expect(await call(name, args, workspaceRoot, more), `${name} ${path}`).toMatchObject(refused);
  }
}

describe("OtherBench's own folders", () => {
  it('are closed to a chat whose folder contains them, and nothing beside them is', async () => {
    for (const path of ['data/otherbench.db', 'data/otherbench.db-wal', 'data/otherbench.db.before-schema-70', 'data/otherbench.db.attachments/ab/abcd', 'data/job-git/job/a.txt', 'app/keys/secrets.json', 'app/../data/otherbench.db', join(data, 'otherbench.db')]) await closed(path, home);
    expect(readFileSync(join(data, 'otherbench.db'), 'utf8')).toBe(SECRET);
    expect(await call('list_dir', { path: 'data' }, home)).toMatchObject(refused);
    expect(await call('write_file', { path: 'data/new/x.txt', content: 'x' }, home)).toMatchObject(refused);
    expect(existsSync(join(data, 'new'))).toBe(false);
    expect(await call('read_file', { path: 'app/a.txt' }, home)).toMatchObject({ content: `ordinary ${SECRET}` });
    expect(await call('write_file', { path: 'app/new/b.txt', content: 'x' }, home)).not.toHaveProperty('error');
  });

  it('are closed to a chat whose folder is one of them, or that has one as an extra folder', async () => {
    await closed('otherbench.db', data);
    expect(await call('list_dir', {}, data)).toMatchObject(refused);
    expect(await call('search_files', { query: SECRET }, data)).toMatchObject(refused);
    await closed(join(data, 'otherbench.db'), app, { folders: [{ root: data, access: 'readwrite' }] });
    await closed(join(data, 'otherbench.db'), app, { folders: [{ root: home, access: 'readwrite' }] });
  });

  it('are left out of a listing and a search of a folder above them', async () => {
    const listed = await call('list_dir', {}, home);
    expect(listed['entries']).toEqual([{ name: 'app', type: 'dir' }, { name: 'data', type: 'dir' }]);
    const found = await call('search_files', { query: SECRET }, home);
    expect(found['matches']).toEqual([{ path: 'app/a.txt', line: 1, preview: `ordinary ${SECRET}` }]);
    expect(((await call('search_files', { glob: '**/*' }, home))['matches'] as { path: string }[]).map((m) => m.path)).toEqual(['app/a.txt']);
  });

  it('are closed through a link, and a hard link into them is refused', async () => {
    symlinkSync(data, join(app, 'link'), 'junction');
    linkSync(join(data, 'otherbench.db'), join(app, 'hard.txt'));
    await closed('app/link/otherbench.db', home);
    expect(await call('read_file', { path: 'hard.txt' }, app)).toMatchObject({ error: true, code: 'hard_link' });
    // The chat's folder is itself a link to one around them.
    symlinkSync(home, join(home, 'app', 'up'), 'junction');
    await closed('data/otherbench.db', join(app, 'up'));
  });

  it.runIf(process.platform === 'win32')('are closed under the other names Windows has for them', async () => {
    const before = readdirSync(data);
    for (const path of ['DATA/otherbench.db', 'data./otherbench.db', 'data::$INDEX_ALLOCATION/otherbench.db', 'data/otherbench.db::$DATA', 'data./new.txt', 'data /new.txt']) {
      await closed(path, home);
    }
    // Where this leads can't be told.
    expect(await call('read_file', { path: 'app/.. /data/otherbench.db' }, home)).toMatchObject({ error: true, code: 'secret_file', message: expect.stringContaining("couldn't be checked") as string });
    expect(readdirSync(data)).toEqual(before);
    expect(readFileSync(join(data, 'otherbench.db'), 'utf8')).toBe(SECRET);
  });

  it.runIf(process.platform === 'win32')('are closed on a substituted drive', async (test) => {
    const drive = [...'QRSTUVWXYZ'].map((l) => `${l}:`).find((d) => !existsSync(`${d}\\`));
    if (!drive) return test.skip();
    execFileSync('subst', [drive, home]);
    try {
      await closed('data/otherbench.db', `${drive}\\`);
      expect(await call('read_file', { path: 'app/a.txt' }, `${drive}\\`)).toMatchObject({ content: `ordinary ${SECRET}` });
      expect(await call('read_file', { path: 'a.txt' }, `${drive}\\data\\job-git\\job`)).toMatchObject({ content: 'job file' });
    } finally {
      execFileSync('subst', [drive, '/D']);
    }
  });

  it('let a chat work in its own folder inside one, and only there', async () => {
    const job = join(data, 'job-git', 'job');
    const chats: [string, Partial<ToolContext>][] = [[job, {}], [app, { folders: [{ root: job, access: 'readwrite' }] }]];
    for (const [ws, more] of chats) {
      expect(await call('read_file', { path: join(job, 'a.txt') }, ws, more)).toMatchObject({ content: 'job file' });
      expect(await call('write_file', { path: join(job, 'b.txt'), content: 'x' }, ws, more)).not.toHaveProperty('error');
      expect(await call('search_files', { path: job, query: 'job file' }, ws, more)).toMatchObject({ matches: [{ path: 'a.txt' }] });
      expect(await call('read_file', { path: join(data, 'otherbench.db') }, ws, more)).toMatchObject({ error: true });
    }
    symlinkSync(data, join(job, 'up'), 'junction');
    await closed('up/otherbench.db', job, { folders: [{ root: home, access: 'readwrite' }] });
  });

  it('never let that open what is always closed, wherever it is', async () => {
    await closed('ab/abcd', join(data, 'otherbench.db.attachments'));
    await closed('c/config.toml', join(data, 'otherbench.db.codex', 'homes'));
    // A chat's folder inside the data folder that holds the folder of the secrets.
    const nested = join(data, 'job-git', 'job', 'keys');
    put(join(nested, 'secrets.json'));
    const moved = join(home, 'moved');
    put(join(moved, 'abcd'));
    rmSync(join(data, 'otherbench.db.codex'), { recursive: true });
    symlinkSync(moved, join(data, 'otherbench.db.codex'), 'junction');
    const store = new InMemoryStore();
    provider = new OtherBenchToolProvider(store, new PermissionBroker(store), { listFor: () => [], refresh: async () => {}, shutdown: async () => {} }, { ownFolders: { folders: [data, nested], always: [join(data, 'otherbench.db.codex')] } });
    expect(await call('read_file', { path: 'keys/secrets.json' }, join(data, 'job-git', 'job'))).toMatchObject(refused);
    expect(await call('read_file', { path: 'abcd' }, moved)).toMatchObject(refused);
  });

  it("leave the library's files readable, unless it leads back to the data folder", async () => {
    expect(await call('read_file', { path: 'data/library/skills/tidy/SKILL.md' }, home)).toMatchObject({ content: 'be tidy' });
    const skill = join(data, 'library', 'skills', 'tidy');
    expect(await call('read_file', { path: join(skill, 'SKILL.md') }, app, { folders: [{ root: skill, access: 'read' }] })).toMatchObject({ content: 'be tidy' });
    rmSync(join(data, 'library'), { recursive: true });
    symlinkSync(data, join(data, 'library'), 'junction');
    await closed('data/library/otherbench.db', home);
    await closed('data/otherbench.db', home);
  });

  it('take no note from save_note either', async () => {
    const note = { file: 'a.md', content: '# A', summary: 'a' };
    expect(await call('save_note', note, home, { notesRoot: data })).toMatchObject(refused);
    expect(existsSync(join(data, 'a.md'))).toBe(false);
    expect(await call('save_note', note, home, { notesRoot: app })).not.toHaveProperty('error');
  });

  it('refuse everything when it can not be told where they are', async () => {
    const store = new InMemoryStore();
    const nowhere = join(home, 'nowhere');
    symlinkSync(join(home, 'gone'), nowhere, 'junction');
    provider = new OtherBenchToolProvider(store, new PermissionBroker(store), { listFor: () => [], refresh: async () => {}, shutdown: async () => {} }, { ownFolders: { folders: [nowhere], always: [] } });
    expect(await call('read_file', { path: 'a.txt' }, app)).toMatchObject({ error: true, code: 'secret_file', message: expect.stringContaining("couldn't be checked") as string });
  });

  it("aren't the engine's to open: what a call's context says of them counts for nothing", async () => {
    await closed('data/otherbench.db', home, { ownFolders: { folders: [], always: [] }, library: data });
  });
});
