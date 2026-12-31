import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ownFolderCheck } from '@otherbench/core/domain/own-folders.js';
import { toolContextFor } from '@otherbench/core/domain/tool-context.js';
import type { EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import { AiSdkChatEngine } from '@otherbench/engine-aisdk/engine.js';
import { createApp } from '../src/app.js';
import { createContainer, type Container } from '../src/container.js';
import { ownFoldersOf } from '../src/own-folders.js';

/** OtherBench's own folders, through the real server with its database in a file, for a chat on a model API. */

let home: string;
let data: string;
let container: Container;
/** What the model calls in the next reply. */
let calls: [string, Record<string, unknown>][];
let results: Record<string, unknown>[];
/** What each reply was asked with. */
let prompts: unknown[];

beforeEach(async () => {
  calls = [];
  results = [];
  prompts = [];
  vi.spyOn(AiSdkChatEngine.prototype, 'stream').mockImplementation(async function* (req: EngineRequest) {
    prompts.push({ ...req, tools: [], signal: null });
    for (const [name, args] of req.purpose === 'utility' ? [] : calls) {
      results.push((await req.tools.find((t) => t.name === name)!.execute(args, toolContextFor(req, req.signal, 'call'))) as Record<string, unknown>);
    }
    yield { type: 'finish', usage: { tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensReasoning: 0 }, finishReason: 'stop' };
  });
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-data-access-')));
  data = join(home, '.otherbench');
  mkdirSync(join(data, 'library', 'skills', 'tidy'), { recursive: true });
  writeFileSync(join(data, 'library', 'skills', 'tidy', 'SKILL.md'), 'be tidy');
  writeFileSync(join(home, 'notes.txt'), 'my aes-256-gcm notes');
  container = await createContainer({ dbPath: join(data, 'otherbench.db'), secretsPath: join(data, 'secrets.json') });
  await container.secrets.set('k', 'hunter2');
  const toolPolicy: ToolPolicy = { fs: 'readwrite', shell: false, mcpServerIds: [], approvalMode: 'ask_on_mutate' };
  container.store.connections.create({ id: 'mock', name: 'Mock', kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
  container.store.profiles.create({ id: 'mock', name: 'Mock', description: null, colour: null, connectionId: 'mock', modelId: 'mock-standard', systemPrompt: null, params: {}, toolPolicy, isDefault: true, archivedAt: null });
});
afterEach(async () => {
  vi.restoreAllMocks();
  container.close();
  await container.settled?.();
  rmSync(home, { recursive: true, force: true });
});

const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function reply(workspaceRoot: string, ...asked: typeof calls): Promise<Record<string, unknown>[]> {
  calls = asked;
  results = [];
  const app = createApp(container);
  const chat = (await (await app.request('/api/chats', json({ profileId: 'mock', workspaceRoot }))).json()) as { id: string };
  const res = await app.request(`/api/chats/${chat.id}/turns`, json({ parentId: null, parts: [{ type: 'text', text: 'hi' }], profileIds: ['mock'] }));
  const id = ((await res.json()) as { assistantMessageIds: string[] }).assistantMessageIds[0]!;
  await vi.waitFor(() => expect(container.store.messages.get(id)!.status).toBe('complete'), { timeout: 15_000 });
  return results;
}

describe("OtherBench's data folder", () => {
  it('is closed to a chat on a model API whose folder contains it', async () => {
    const refused = { error: true, code: 'secret_file', message: expect.stringContaining("OtherBench's own folders") as string };
    const word = Object.keys(JSON.parse(readFileSync(join(data, 'secrets.json'), 'utf8')) as object)[0]!;
    writeFileSync(join(home, 'other.txt'), word);
    const got = await reply(
      home,
      ['read_file', { path: '.otherbench/otherbench.db' }],
      ['read_file', { path: '.otherbench/secrets.json' }],
      ['read_file', { path: join(data, 'secrets.json.key') }],
      ['search_files', { query: word }],
      ['read_file', { path: 'notes.txt' }],
      ['read_file', { path: '.otherbench/library/skills/tidy/SKILL.md' }]
    );
    expect(got.slice(0, 3)).toEqual([refused, refused, refused]);
    expect(got[3]!['matches']).toEqual([{ path: 'other.txt', line: 1, preview: word }]);
    expect(got[4]).toMatchObject({ content: 'my aes-256-gcm notes' });
    expect(got[5]).toMatchObject({ content: 'be tidy' });
  });

  it("is closed to what a project's rules import and to where its settings keep notes", async () => {
    writeFileSync(join(home, 'AGENTS.md'), 'House rules.\n@.otherbench/secrets.json.key\n@notes.txt\n@.otherbench/library/skills/tidy/SKILL.md');
    mkdirSync(join(data, 'addon-data', 'x'), { recursive: true });
    writeFileSync(join(data, 'addon-data', 'x', 'MEMORY.md'), 'addon secret');
    mkdirSync(join(home, '.claude'));
    writeFileSync(join(home, '.claude', 'settings.local.json'), JSON.stringify({ autoMemoryDirectory: join(data, 'addon-data', 'x') }));
    const key = readFileSync(join(data, 'secrets.json.key'), 'utf8').trim();
    await reply(home);
    const sent = JSON.stringify(prompts);
    expect(sent).toContain('my aes-256-gcm notes');
    expect(sent).toContain('be tidy');
    expect(sent).not.toContain(key);
    expect(sent).not.toContain('addon secret');
    expect(sent).not.toContain('addon-data');
  });

  it('lets a chat work in a folder of its own there', async () => {
    const job = join(data, 'job-git', 'job');
    mkdirSync(job, { recursive: true });
    writeFileSync(join(job, 'a.txt'), 'job file');
    expect(await reply(job, ['read_file', { path: 'a.txt' }], ['read_file', { path: join(data, 'secrets.json') }])).toMatchObject([{ content: 'job file' }, { error: true }]);
  });
});

it('closes the database, secrets and attachments where a link leads to them too', () => {
  const real = join(home, 'real');
  mkdirSync(real);
  writeFileSync(join(real, 'x.db'), '');
  symlinkSync(real, join(home, 'linked'), 'junction');
  const own = ownFoldersOf({ dbPath: join(home, 'linked', 'x.db'), secretsPath: join(data, 'secrets.json'), dataDir: join(home, 'linked') });
  expect(own.folders).toEqual([join(home, 'linked'), data]);
  expect(own.library).toBe(join(home, 'linked', 'library'));
  // Each folder of a secret as a chat's own, which opens the rest of it.
  const isClosed = ownFolderCheck({ ...own, folders: [] }, []);
  for (const path of [join(real, 'x.db-wal'), join(real, 'x.db.before-schema-9'), join(home, 'linked', 'x.db.attachments', 'a'), join(real, 'older.db.attachments', 'a'), join(real, 'older.db.codex', 'a'), join(data, 'secrets.json.key'), join(data, 'login.json'), join(data, 'node-a.key'), join(data, 'remote-access', 'k'), join(data, 'https', 'ca.key')]) {
    expect(isClosed(path), path).toBe('own');
  }
  for (const path of [join(real, 'x.db.imported', 'a.md'), join(real, 'x.txt'), join(data, 'node-tools', 'a')]) expect(isClosed(path), path).toBeNull();
});

it('says once in the log that a folder can not be found, and closes everything', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  symlinkSync(join(home, 'gone'), join(data, 'https'), 'junction');
  const own = ownFoldersOf({ dbPath: ':memory:', secretsPath: join(data, 'secrets.json'), dataDir: data });
  for (let i = 0; i < 2; i++) expect(ownFolderCheck(own, [])(join(home, 'notes.txt'))).toBe('unknown');
  expect(warn).toHaveBeenCalledOnce();
  expect(warn.mock.calls[0]![0]).toContain(join(data, 'https'));
});
