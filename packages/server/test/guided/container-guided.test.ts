import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { guidedPolicy } from '@otherbench/core/domain/guided.js';
import type { Chat } from '@otherbench/core/ports/store.js';
import { createApp } from '../../src/app.js';
import { createContainer, type Container } from '../../src/container.js';

let dir: string;
let container: Container;
beforeEach(async () => {
  // The long name: see container-addons.test.ts.
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-container-guided-')));
  const folder = join(dir, 'addons', 'helper');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'addon.json'), JSON.stringify({ id: 'helper', name: 'Helper', version: '0.0.1', apiVersion: 1, main: 'main.mjs' }));
  // An add-on that makes a guided chat on request, with one tool whose handler records what it was given.
  writeFileSync(
    join(folder, 'main.mjs'),
    `export function activate(host) {
  globalThis.__guidedCalls = [];
  host.guided.handle({ mark_step: async (args, call) => { globalThis.__guidedCalls.push({ args, chatId: call.chatId }); return { marked: true }; } });
  host.routes({ fetch: async (req) => {
    const url = new URL(req.url);
    if (url.pathname === '/make') {
      const { chatId } = host.guided.createChat({
        title: 'VAT fixes', profileId: url.searchParams.get('profile'), instructions: 'Take them through it.',
        data: [{ label: 'Steps', text: '1. Fix line 6.' }],
        tools: [{ name: 'mark_step', description: 'Mark a step done.', parameters: { type: 'object', properties: { n: { type: 'number' } } } }],
      });
      return new Response(JSON.stringify({ chatId, chats: host.guided.chats() }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (url.pathname === '/end') {
      host.guided.end(url.searchParams.get('chat'), 'it was taken back.');
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('no', { status: 404 });
  } });
}`
  );
  container = await createContainer({ dbPath: join(dir, 'otherbench.db'), secretsPath: join(dir, 'secrets.json') });
  container.store.connections.create({ id: 'cc', name: 'CC', kind: 'claude_code', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null });
  container.store.profiles.create({
    id: 'p1', name: 'CC', description: null, colour: null, connectionId: 'cc', modelId: 'opus', systemPrompt: 'PROFILE-PROMPT', params: {},
    toolPolicy: { fs: 'readwrite', shell: true, mcpServerIds: [], approvalMode: 'always_ask' }, isDefault: true, archivedAt: null,
  });
});
afterEach(async () => {
  container.close();
  await container.settled?.();
  rmSync(dir, { recursive: true, force: true });
});

async function make(): Promise<string> {
  const res = await createApp(container).request('/api/addons/helper/make?profile=p1');
  expect(res.status).toBe(200);
  const body = (await res.json()) as { chatId: string; chats: { chatId: string; title: string; ended: boolean }[] };
  expect(body.chats).toEqual([{ chatId: body.chatId, title: 'VAT fixes', ended: false, endedReason: null }]);
  return body.chatId;
}

describe('guided chats through a real container', () => {
  it('makes a chat recorded as guided before its first turn, kept out of memory, with no folder or app', async () => {
    const chatId = await make();
    const row = container.store.guidedChats.get(chatId);
    expect(row).toMatchObject({ addonId: 'helper', addonName: 'Helper', instructions: 'Take them through it.', endedReason: null });
    expect(container.store.chats.get(chatId)).toMatchObject({ title: 'VAT fixes', workspace: null, appId: null, projectId: null, autoMode: false, memoryExcluded: true });
    const res = await createApp(container).request(`/api/chats/${chatId}`);
    expect(((await res.json()) as Chat).guided).toEqual({ addonId: 'helper', addonName: 'Helper', endedReason: null, here: true });
    expect(container.store.chats.get(chatId)!.locked).toBe('guided:helper');
  });

  it("gives TurnRunner the chat's tools, which run the add-on's handler only through the guided rule", async () => {
    const chatId = await make();
    const turn = container.guided!.turnFor(chatId)!;
    expect(turn.tools.map((t) => `${t.source}:${t.name}`)).toEqual(['addon:mark_step']);
    const [gated] = container.toolProvider.gateGuidedTools(turn.tools, guidedPolicy());
    // Audit rows belong to a reply, as a real turn's calls do.
    container.store.messages.create({ id: 'm1', chatId, parentId: null, role: 'assistant', parts: [], status: 'complete', error: null, producedBy: null });
    const base = { chatId, messageId: 'm1', profileId: 'p1', workspaceRoot: null, signal: new AbortController().signal };
    // Outside the guided context: refused, the handler never runs.
    await expect(gated!.execute({ n: 1 }, base)).resolves.toMatchObject({ error: true, code: 'permission_denied' });
    expect((globalThis as { __guidedCalls?: unknown[] }).__guidedCalls).toEqual([]);
    // In it: run, and audited as guided.
    await expect(gated!.execute({ n: 1 }, { ...base, guided: { tools: ['mark_step'] } })).resolves.toEqual({ marked: true });
    expect((globalThis as { __guidedCalls?: unknown[] }).__guidedCalls).toEqual([{ args: { n: 1 }, chatId }]);
    expect(container.store.audit.list(chatId).map((a) => a.grantedBy)).toEqual(expect.arrayContaining(['guided', 'deny:guided']));
  });

  it('refuses to move a guided chat to another machine, give it a folder or an app, or hand it over', async () => {
    const chatId = await make();
    const app = createApp(container);
    container.store.projects.create({ id: 'proj', name: 'Shop', workspaceRoot: null, defaultProfileId: null, instructions: 'PROJECT-INSTRUCTIONS' });
    for (const body of [{ workspacePath: dir }, { folders: [] }, { appId: 'some-app' }, { projectId: 'proj' }, { autoMode: true }, { planMode: true }]) {
      const res = await app.request(`/api/chats/${chatId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      expect(res.status, JSON.stringify(body)).toBeGreaterThanOrEqual(400);
    }
    const folder = await app.request(`/api/chats/${chatId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workspacePath: dir }) });
    expect(folder.status).toBe(409);
    for (const body of [{ projectId: 'proj' }, { autoMode: true }, { planMode: true }]) {
      const res = await app.request(`/api/chats/${chatId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      expect(res.status, JSON.stringify(body)).toBe(409);
    }
    expect(container.store.chats.get(chatId)).toMatchObject({ workspace: null, projectId: null, autoMode: false });
    expect(container.store.chats.get(chatId)!.planMode ?? false).toBe(false);
    // A rename is fine.
    const rename = await app.request(`/api/chats/${chatId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Renamed' }) });
    expect(rename.status).toBe(200);
    await expect(container.handover!.start(chatId, 'm1')).rejects.toMatchObject({ kind: 'guided_chat' });
  });

  it('ends a chat when its add-on says so, which the chat then shows', async () => {
    const chatId = await make();
    await createApp(container).request(`/api/addons/helper/end?chat=${chatId}`);
    expect(container.store.guidedChats.get(chatId)!.endedReason).toBe('it was taken back.');
    const res = await createApp(container).request(`/api/chats/${chatId}`);
    expect(((await res.json()) as Chat).guided?.endedReason).toBe('it was taken back.');
  });
});
