import { describe, expect, it } from 'vitest';
import { InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { Container } from '../../src/container.js';
import { releaseCommandsRoutes } from '../../src/routes/release-commands.js';

function setup(here = true) {
  const store = new InMemoryStore();
  store.apps.create({ id: 'app-1', name: 'App' });
  const container = { store, atThisMachine: () => here } as unknown as Container;
  const app = releaseCommandsRoutes(container);
  const send = async (method: string, path: string, body?: unknown) => {
    const r = await app.request(path, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await r.text();
    let json: Record<string, any>;
    try {
      json = JSON.parse(text) as Record<string, any>;
    } catch {
      json = { error: text };
    }
    return { status: r.status, json };
  };
  return { store, send, container };
}
const NEW = { appId: 'app-1', name: 'Build', purpose: 'build', place: 'pc', command: 'npm run build', timeoutMinutes: 10 };

describe('release command routes', () => {
  it('save a command unapproved, and approve exactly what was shown', async () => {
    const { send } = setup();
    const made = await send('POST', '/', NEW);
    expect(made.status).toBe(201);
    expect(made.json.command).toMatchObject({ approved: false, approvedHash: null, subfolder: '' });
    const { id, hash } = made.json.command;
    // The page showed this; meanwhile it changed.
    await send('PATCH', `/${id}`, { command: 'npm run build:prod' });
    expect((await send('POST', `/${id}/approve`, { hash })).status).toBe(409);
    const now = (await send('GET', '/?appId=app-1')).json.commands[0];
    expect(now).toMatchObject({ approved: false, command: 'npm run build:prod' });
    expect((await send('POST', `/${id}/approve`, { hash: now.hash })).json.command.approved).toBe(true);
    // Renaming keeps it; changing what runs or where does not.
    expect((await send('PATCH', `/${id}`, { name: 'Build it' })).json.command.approved).toBe(true);
    for (const change of [{ place: 'sandbox' }, { subfolder: 'web' }, { timeoutMinutes: 11 }, { purpose: 'publish' }]) {
      await send('POST', `/${id}/approve`, { hash: (await send('GET', '/?appId=app-1')).json.commands[0].hash });
      expect((await send('PATCH', `/${id}`, change)).json.command.approved, JSON.stringify(change)).toBe(false);
    }
  });

  it('refuse a command that does not check out', async () => {
    const { send } = setup();
    for (const bad of [{ appId: 'nope' }, { name: '' }, { purpose: 'deploy' }, { place: 'vps' }, { command: 'a\nb' }, { command: 'npm test \u202e' }, { command: 'npm\u200btest' }, { command: '' }, { subfolder: '../x' }, { subfolder: '.git' }, { subfolder: 'C:/x' }, { timeoutMinutes: 0 }, { timeoutMinutes: 500 }, { optional: 'yes' }, { purpose: 'build', optional: true }, { place: 'emulator' }, { place: 'emulator', avd: '../x' }, { place: 'emulator', avd: 'Pixel', purpose: 'build' }, { place: 'pc', avd: 'Pixel' }]) {
      expect((await send('POST', '/', { ...NEW, ...bad })).status, JSON.stringify(bad)).toBe(400);
    }
    const { id } = (await send('POST', '/', NEW)).json.command;
    expect((await send('PATCH', `/${id}`, { appId: 'other' })).status).toBe(400);
    expect((await send('POST', `/${id}/approve`, { hash: 'x' })).status).toBe(400);
    expect((await send('POST', '/nope/approve', { hash: 'a'.repeat(64) })).status).toBe(404);
  });

  it('are seen and changed only at this machine', async () => {
    const here = setup();
    const { id, hash } = (await here.send('POST', '/', NEW)).json.command;
    const away = setup(false);
    away.store.releaseCommands.create(id, { appId: 'app-1', name: 'B', purpose: 'build', place: 'pc', command: 'x', subfolder: '', timeoutMinutes: 1 });
    expect((await away.send('POST', '/', NEW)).status).toBe(403);
    expect((await away.send('PATCH', `/${id}`, { name: 'x' })).status).toBe(403);
    expect((await away.send('POST', `/${id}/approve`, { hash })).status).toBe(403);
    expect((await away.send('DELETE', `/${id}`)).status).toBe(403);
    expect((await away.send('GET', '/')).status).toBe(403);
  });

  it('go with their app', async () => {
    const { send, store } = setup();
    await send('POST', '/', NEW);
    store.apps.delete('app-1');
    expect(store.releaseCommands.list()).toEqual([]);
  });
});
