import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { guidedLock, JOB_LOCK } from '@otherbench/core/domain/chat-lock.js';
import type { Chat } from '@otherbench/core/ports/store.js';
import { createApp } from '../../src/app.js';
import { createContainer, type Container } from '../../src/container.js';

/**
 * The laptop's side: a guided chat and a job chat the PC made have synced here, with their locks (chat.locked) but
 * without their local rows (guided_chat, job_chat never sync). Everything must be refused here as on the PC.
 */
let dir: string;
let container: Container;
beforeEach(async () => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-paired-lock-')));
  container = await createContainer({ dbPath: join(dir, 'otherbench.db'), secretsPath: join(dir, 'secrets.json') });
  const s = container.store;
  s.connections.create({ id: 'cc', name: 'CC', kind: 'mock', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
  s.profiles.create({ id: 'p1', name: 'P', description: null, colour: null, connectionId: 'cc', modelId: 'm', systemPrompt: null, params: {}, toolPolicy: { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: true, archivedAt: null });
  const pc = 'pc';
  s.chats.create({ id: 'g', title: 'VAT fixes', profileId: 'p1', headMessageId: null, workspace: null, pinned: false, archivedAt: null, runsOn: pc, memoryExcluded: true, locked: guidedLock('helper') });
  s.chats.create({ id: 'j', title: 'Job', profileId: 'p1', headMessageId: null, workspace: null, pinned: false, archivedAt: null, runsOn: pc, memoryExcluded: true, locked: JOB_LOCK });
  // And the same two as if this were the machine that made them but their rows were lost: run here, refused all the same.
  s.chats.create({ id: 'g-here', title: 'Lost row', profileId: 'p1', headMessageId: null, workspace: null, pinned: false, archivedAt: null, locked: guidedLock('helper') });
  s.chats.create({ id: 'j-here', title: 'Lost job row', profileId: 'p1', headMessageId: null, workspace: null, pinned: false, archivedAt: null, locked: JOB_LOCK });
  s.projects.create({ id: 'proj', name: 'Shop', workspaceRoot: null, defaultProfileId: null });
  s.apps.create({ id: 'app1', name: 'App' });
});
afterEach(async () => {
  container.close();
  await container.settled?.();
  rmSync(dir, { recursive: true, force: true });
});

const patch = (id: string, body: unknown) => createApp(container).request(`/api/chats/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('a locked chat on a machine without its row', () => {
  it('refuses to take a guided chat over, or give it a folder, extra folders, an app, a project, Auto or Plan', async () => {
    const self = container.store.nodes.self().id;
    for (const body of [{ runsOn: self }, { workspacePath: dir }, { folders: [{ path: dir, access: 'read' }] }, { appId: 'app1' }, { projectId: 'proj' }, { autoMode: true }, { planMode: true }]) {
      const res = await patch('g', body);
      expect(res.status, JSON.stringify(body)).toBe(409);
    }
    expect(container.store.chats.get('g')).toMatchObject({ runsOn: 'pc', workspace: null, appId: null, projectId: null, autoMode: false, locked: 'guided:helper' });
    // A rename is fine, and the lock is kept whatever the body says.
    expect((await patch('g', { title: 'Renamed', locked: null })).status).toBe(200);
    expect(container.store.chats.get('g')).toMatchObject({ title: 'Renamed', locked: 'guided:helper' });
  });

  it('refuses to take a job chat over or change its folder', async () => {
    const self = container.store.nodes.self().id;
    for (const body of [{ runsOn: self }, { workspacePath: dir }]) expect((await patch('j', body)).status, JSON.stringify(body)).toBe(409);
    expect(container.store.chats.get('j')!.runsOn).toBe('pc');
  });

  it('shows the guided chat as one from another machine', async () => {
    const res = await createApp(container).request('/api/chats/g');
    expect(((await res.json()) as Chat).guided).toEqual({ addonId: 'helper', addonName: 'helper', endedReason: null, here: false });
  });

  it('refuses a turn in either, never running it as an ordinary chat', async () => {
    for (const id of ['g-here', 'j-here']) {
      const res = await createApp(container).request(`/api/chats/${id}/turns`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parentId: null, parts: [{ type: 'text', text: 'go' }], profileIds: ['p1'] }) });
      const body = (await res.json()) as { assistantMessageIds?: string[] };
      const replyId = body.assistantMessageIds?.[0];
      if (replyId) {
        for (let i = 0; i < 50 && container.store.messages.get(replyId)!.status === 'streaming'; i++) await new Promise((r) => setTimeout(r, 20));
        const reply = container.store.messages.get(replyId)!;
        expect(reply.status, id).toBe('error');
        expect(reply.error?.message, id).toMatch(/from another machine/);
      } else {
        expect(res.status, id).toBeGreaterThanOrEqual(400);
      }
    }
  });

  it('refuses to hand either over, or send other chats\' work to the guided one', async () => {
    container.store.messages.create({ id: 'u1', chatId: 'g-here', parentId: null, role: 'user', parts: [{ type: 'text', text: 'hi' }], status: 'complete', error: null, producedBy: null });
    container.store.messages.create({ id: 'a1', chatId: 'g-here', parentId: 'u1', role: 'assistant', parts: [{ type: 'text', text: 'hello' }], status: 'complete', error: null, producedBy: null });
    await expect(container.handover!.start('g-here', 'a1')).rejects.toMatchObject({ kind: 'guided_chat' });
    container.store.messages.create({ id: 'u2', chatId: 'j-here', parentId: null, role: 'user', parts: [{ type: 'text', text: 'hi' }], status: 'complete', error: null, producedBy: null });
    container.store.messages.create({ id: 'a2', chatId: 'j-here', parentId: 'u2', role: 'assistant', parts: [{ type: 'text', text: 'hello' }], status: 'complete', error: null, producedBy: null });
    await expect(container.handover!.start('j-here', 'a2')).rejects.toMatchObject({ kind: 'job_chat' });
  });
});
