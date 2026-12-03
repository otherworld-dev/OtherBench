import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { guidedPolicy } from '@otherbench/core/domain/guided.js';
import type { Chat } from '@otherbench/core/ports/store.js';
import { createApp } from '../../src/app.js';
import { createContainer, type Container } from '../../src/container.js';
import { chatRoots } from '../../src/view/roots.js';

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
        appId: url.searchParams.get('app'),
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

async function make(appId?: string): Promise<string> {
  const res = await createApp(container).request(`/api/addons/helper/make?profile=p1${appId ? `&app=${appId}` : ''}`);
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

  it('lists one under an app and gives it nothing of the app: no folder, notes, viewer roots, moves or handover', async () => {
    const work = join(dir, 'work');
    const extra = join(dir, 'extra');
    const moved = join(dir, 'moved');
    for (const d of [work, extra, moved]) mkdirSync(d);
    writeFileSync(join(work, 'a.txt'), 'SECRET');
    const app = createApp(container);
    const send = (method: string, path: string, body?: unknown) => app.request(path, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const self = container.store.nodes.self().id;
    container.store.projects.create({ id: 'proj', name: 'Shop', workspaceRoot: null, defaultProfileId: null, instructions: 'PROJECT-INSTRUCTIONS' });
    container.store.projects.update('proj', { folders: [{ workspace: { kind: 'machine', nodeId: self, root: extra }, access: 'readwrite' }] } as never);
    for (const id of ['app-1', 'app-2']) container.store.apps.create({ id, name: id, workspace: { kind: 'machine', nodeId: self, root: work }, linkedProjectId: 'proj' });
    const chatId = await make('app-1');
    const view = (await (await send('GET', `/api/chats/${chatId}`)).json()) as Chat & { workspaceRoot: string | null };
    expect(view).toMatchObject({ appId: 'app-1', workspaceRoot: null, guided: { addonId: 'helper', here: true } });
    expect(chatRoots(container, container.store.chats.get(chatId)!)).toEqual({ workspaceRoot: null, folders: [], elsewhere: null });
    expect((await send('POST', `/api/apps/app-1/notes/facts`, { text: 'from a guided chat', chatId })).status).toBe(409);
    expect(container.store.appNotes.get('app-1')).toBeNull();
    for (const body of [{ appId: 'app-2' }, { appId: 'app-1' }, { projectId: 'proj' }, { autoMode: true }, { planMode: true }, { workspacePath: work }]) expect((await send('PATCH', `/api/chats/${chatId}`, body)).status, JSON.stringify(body)).toBeGreaterThanOrEqual(400);
    await expect(container.handover!.start(chatId, 'm1')).rejects.toMatchObject({ kind: 'guided_chat' });
    // The app's folder moves its other chats and leaves this one.
    expect((await send('PATCH', '/api/apps/app-1', { workspacePath: moved })).status).toBe(200);
    expect(container.store.chats.get(chatId)).toMatchObject({ appId: 'app-1', workspace: null, projectId: null });
    // Deleting the app works as ever, and the chat stays, guided.
    expect((await send('DELETE', '/api/apps/app-1')).status).toBe(204);
    expect(container.store.chats.get(chatId)).toMatchObject({ appId: null, workspace: null, locked: 'guided:helper' });
    expect(container.guided!.turnFor(chatId)!.tools.map((x) => x.name)).toEqual(['mark_step']);
    // And it deletes like any chat.
    expect((await send('DELETE', `/api/chats/${chatId}`)).status).toBeLessThan(300);
    expect(container.store.chats.get(chatId)).toBeNull();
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
