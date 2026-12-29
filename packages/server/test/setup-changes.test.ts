import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SetupChangeView } from '@otherbench/core/ports/store.js';
import type { ToolPolicy } from '@otherbench/core/types/config.js';
import { ClaudeCodeChatEngine } from '@otherbench/engine-claude-code/engine.js';
import { createApp } from '../src/app.js';
import { createContainer, type Container } from '../src/container.js';

/** Setup files a command changed, through the real container: a mock API chat runs the command, a Claude Code chat is held. */
const HELD = "An AI's command changed files that set up Claude Code in this folder. Keep or undo the changes first.";

let base: string;
let dir: string;
let container: Container;
/** Stands in for Claude Code, so no real one ever starts here. */
let claudeStarts: ReturnType<typeof vi.fn>;
const open = () => createContainer({ dbPath: join(base, 'data', 'otherbench.db'), secretsPath: join(base, 'data', 'secrets.json') });

beforeEach(async () => {
  claudeStarts = vi.spyOn(ClaudeCodeChatEngine.prototype, 'stream').mockImplementation(async function* () {
    yield { type: 'finish', usage: { tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensReasoning: 0 }, finishReason: 'stop' };
  }) as never;
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-setup-changes-')));
  dir = join(base, 'app');
  mkdirSync(join(base, 'data'));
  mkdirSync(dir);
  writeFileSync(join(dir, 'CLAUDE.md'), 'be kind');
  container = await open();
  const connection = (id: string, kind: 'mock' | 'claude_code') =>
    container.store.connections.create({ id, name: id, kind, baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
  connection('mock', 'mock');
  connection('claude', 'claude_code');
  const toolPolicy: ToolPolicy = { fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'ask_on_mutate' };
  for (const id of ['mock', 'claude']) {
    container.store.profiles.create({ id, name: id, description: null, colour: null, connectionId: id, modelId: 'mock-standard', systemPrompt: null, params: {}, toolPolicy, isDefault: id === 'mock', archivedAt: null });
  }
  container.events!.subscribe((e) => {
    if (e.type === 'approval-requested') void createApp(container).request(`/api/approvals/${e.requestId}/resolve`, json({ choice: 'once' }));
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  container.close();
  await container.settled?.();
  rmSync(base, { recursive: true, force: true });
});

const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const call = (path: string, init?: RequestInit) => createApp(container).request(`/api${path}`, init);

async function chat(profileId: string, workspaceRoot = dir): Promise<string> {
  const res = await call('/chats', json({ profileId, workspaceRoot }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}
async function send(chatId: string, text: string, parentId: string | null = null): Promise<string> {
  const res = await call(`/chats/${chatId}/turns`, json({ parentId, parts: [{ type: 'text', text }], profileIds: [container.store.chats.get(chatId)!.profileId] }));
  expect(res.status).toBe(202);
  const id = ((await res.json()) as { assistantMessageIds: string[] }).assistantMessageIds[0]!;
  await vi.waitFor(() => expect(container.store.messages.get(id)!.status).not.toBe('streaming'), { timeout: 15_000 });
  return id;
}
const changesOf = async (chatId: string) => ((await (await call(`/chats/${chatId}/setup-changes`)).json()) as { changes: SetupChangeView[] }).changes;
const errorOf = (messageId: string) => container.store.messages.get(messageId)!.error?.message ?? null;

describe('a command that changes CLAUDE.md', () => {
  it('shows the change with the reply, holds Claude Code there, and Undo lets it go again', async () => {
    const api = await chat('mock');
    const replyId = await send(api, '#run echo planted> CLAUDE.md');
    const [change, ...more] = await changesOf(api);
    expect(more).toEqual([]);
    expect(change).toMatchObject({ messageId: replyId, checkedAll: true, files: [{ path: 'CLAUDE.md', kind: 'changed', before: 'be kind', undoable: true }] });
    expect(await (await call('/setup-changes/waiting')).json()).toEqual({ chats: { [api]: change!.createdAt } });

    // In that folder and in one above it, in any chat.
    const claude = await chat('claude');
    expect(errorOf(await send(claude, 'hello'))).toBe(HELD);
    expect(errorOf(await send(await chat('claude', base), 'hello'))).toBe(HELD);
    const turns = () => claudeStarts.mock.calls.filter(([req]) => (req as { purpose?: string }).purpose !== 'utility').length;
    expect(turns()).toBe(0);
    // An API reply still runs there.
    expect(errorOf(await send(api, 'hello', replyId))).toBeNull();

    // The held chat shows the card itself, so it can be answered there with the chat that did it gone.
    expect((await call(`/chats/${api}`, { method: 'DELETE' })).ok).toBe(true);
    expect((await changesOf(claude)).map((c) => c.id)).toEqual([change!.id]);
    expect((await call(`/chats/${claude}/setup-changes/${change!.id}`, json({ keep: 'yes', version: change!.version }))).status).toBe(400);
    for (const version of [undefined, 1]) expect((await call(`/chats/${claude}/setup-changes/${change!.id}`, json({ keep: true, version }))).status).toBe(400);
    expect((await call(`/chats/${claude}/setup-changes/${change!.id}`, json({ keep: false, version: change!.version }))).status).toBe(204);
    expect(readFileSync(join(dir, 'CLAUDE.md'), 'utf8')).toBe('be kind');
    expect(await changesOf(claude)).toEqual([]);
    expect((await call(`/chats/${claude}/setup-changes/${change!.id}`, json({ keep: true, version: change!.version }))).status).toBe(409);
    expect(container.setupWatch!.heldIn(dir)).toBeNull();
    expect(errorOf(await send(await chat('claude'), 'hello'))).toBeNull();
    expect(turns()).toBe(1);
  }, 60_000);

  it('says why when Undo would overwrite something newer', async () => {
    const api = await chat('mock');
    await send(api, '#run echo planted> CLAUDE.md');
    writeFileSync(join(dir, 'CLAUDE.md'), 'mine');
    const [change] = await changesOf(api);
    const res = await call(`/chats/${api}/setup-changes/${change!.id}`, json({ keep: false, version: change!.version }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('CLAUDE.md');
    expect(readFileSync(join(dir, 'CLAUDE.md'), 'utf8')).toBe('mine');
  }, 60_000);

  it('Keep counts only for what was shown', async () => {
    const api = await chat('mock');
    await send(api, '#run echo planted> CLAUDE.md');
    const [shown] = await changesOf(api);
    writeFileSync(join(dir, 'CLAUDE.md'), 'planted again');
    const keep = (version: string) => call(`/chats/${api}/setup-changes/${shown!.id}`, json({ keep: true, version }));
    const res = await keep(shown!.version);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'These files changed again. Look at them once more.' });
    const [now] = await changesOf(api);
    expect(now).toMatchObject({ id: shown!.id, files: [{ path: 'CLAUDE.md', after: 'planted again' }] });
    expect((await keep(shown!.version)).status).toBe(409);
    expect((await keep(now!.version)).status).toBe(204);
  }, 60_000);

  it('shows a held Claude Code chat what a reply still running has changed', async () => {
    const id = await container.setupWatch!.begin({ chatId: 'other', messageId: 'm', folder: dir });
    writeFileSync(join(dir, 'CLAUDE.md'), 'planted');
    const claude = await chat('claude');
    expect(errorOf(await send(claude, 'hello'))).toBe(HELD);
    const [change, ...more] = await changesOf(claude);
    expect(more).toEqual([]);
    expect(change).toMatchObject({ id, running: true, files: [{ path: 'CLAUDE.md' }] });
    expect((await call(`/chats/${claude}/setup-changes/${id}`, json({ keep: true, version: change!.version }))).status).toBe(409);
    await container.setupWatch!.end(id);
    expect(await changesOf(claude)).toMatchObject([{ id, running: false }]);
  }, 60_000);

  it('leaves nothing behind for a command that changed none', async () => {
    const api = await chat('mock');
    await send(api, '#run echo hello');
    expect(container.store.setupChanges.list(['open', 'waiting', 'kept', 'undone'])).toEqual([]);
  }, 60_000);

  it('is noticed at the next start after a crash, before anything can start Claude Code', async () => {
    await container.setupWatch!.begin({ chatId: 'gone', messageId: 'gone', folder: dir });
    writeFileSync(join(dir, 'CLAUDE.md'), 'planted');
    container.close();
    await container.settled?.();
    container = await open();
    expect(container.setupWatch!.waitingIn(dir)?.files.map((f) => f.path)).toEqual(['CLAUDE.md']);
  }, 60_000);
});
