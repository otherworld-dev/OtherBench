import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatLockedError } from '@otherbench/core/domain/chat-lock.js';
import type { EngineRequest } from '@otherbench/core/ports/chat-engine.js';
import type { Chat } from '@otherbench/core/ports/store.js';
import { createApp } from '../src/app.js';
import { createContainer, type Container } from '../src/container.js';

/** An incognito chat on the real store and container (docs/features/incognito-chat.md). */
let dir: string;
let container: Container;
beforeEach(async () => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-incognito-')));
  container = await createContainer({ dbPath: join(dir, 'otherbench.db'), secretsPath: join(dir, 'secrets.json') });
  const s = container.store;
  s.connections.create({ id: 'cc', name: 'CC', kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
  s.profiles.create({ id: 'p1', name: 'P', description: null, colour: null, connectionId: 'cc', modelId: 'm', systemPrompt: null, params: {}, toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: true, archivedAt: null });
});
afterEach(async () => {
  container.close();
  await container.settled?.();
  rmSync(dir, { recursive: true, force: true });
});

async function createIncognito(): Promise<Chat> {
  const res = await createApp(container).request('/api/chats', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profileId: 'p1', incognito: true }) });
  expect(res.status).toBe(201);
  return (await res.json()) as Chat;
}

describe('an incognito chat', () => {
  it('is stored locked and kept out of memory, and the store itself refuses to let it add to memory', async () => {
    const chat = await createIncognito();
    expect(container.store.chats.get(chat.id)).toMatchObject({ locked: 'incognito', memoryExcluded: true, workspace: null, projectId: null, appId: null });
    expect(() => container.store.chats.update(chat.id, { memoryExcluded: false })).toThrow(ChatLockedError);
    expect(() => container.store.chats.update(chat.id, { projectId: null, title: 'Fine' })).not.toThrow();
  });

  it('runs a turn here like any chat', async () => {
    const chat = await createIncognito();
    const res = await createApp(container).request(`/api/chats/${chat.id}/turns`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parentId: null, parts: [{ type: 'text', text: 'hello' }], profileIds: ['p1'] }) });
    const replyId = ((await res.json()) as { assistantMessageIds: string[] }).assistantMessageIds[0]!;
    for (let i = 0; i < 100 && container.store.messages.get(replyId)!.status === 'streaming'; i++) await new Promise((r) => setTimeout(r, 20));
    expect(container.store.messages.get(replyId)).toMatchObject({ status: 'complete', error: null });
  });

  it("runs in an app, in the app's folder, and its file tools are kept from the notes there", async () => {
    const root = join(dir, 'code');
    mkdirSync(join(root, '.claude', 'memory'), { recursive: true });
    container.store.apps.create({ id: 'app', name: 'App', workspaceRoot: root, defaultProfileId: null });
    const made = await createApp(container).request('/api/chats', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appId: 'app', incognito: true }) });
    const chat = (await made.json()) as Chat;
    const sent: EngineRequest[] = [];
    const stream = container.engine.stream.bind(container.engine);
    vi.spyOn(container.engine, 'stream').mockImplementation((req) => (sent.push(req), stream(req)));
    const res = await createApp(container).request(`/api/chats/${chat.id}/turns`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parentId: null, parts: [{ type: 'text', text: 'hello' }], profileIds: ['p1'] }) });
    const replyId = ((await res.json()) as { assistantMessageIds: string[] }).assistantMessageIds[0]!;
    await vi.waitFor(() => expect(container.store.messages.get(replyId)!.status).not.toBe('streaming'));
    expect(container.store.messages.get(replyId)).toMatchObject({ status: 'complete', error: null });
    const turn = sent.find((req) => req.purpose === 'turn')!;
    expect(turn.workspaceRoot).toBe(root);
    expect(turn.incognito!.closedFolders).toEqual(expect.arrayContaining([join(root, '.claude', 'memory'), join(root, '.agents', 'memory')]));
  });

  it('is never handed over', async () => {
    const chat = await createIncognito();
    container.store.messages.create({ id: 'u1', chatId: chat.id, parentId: null, role: 'user', parts: [{ type: 'text', text: 'hi' }], status: 'complete', error: null, producedBy: null });
    container.store.messages.create({ id: 'a1', chatId: chat.id, parentId: 'u1', role: 'assistant', parts: [{ type: 'text', text: 'hello' }], status: 'complete', error: null, producedBy: null });
    await expect(container.handover!.start(chat.id, 'a1')).rejects.toMatchObject({ kind: 'incognito_chat' });
  });
});
