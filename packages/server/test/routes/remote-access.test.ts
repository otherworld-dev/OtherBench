import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { serve as nodeServe } from '@hono/node-server';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REMOTE_ACCESS_CONFIRM_TEXT } from '@otherbench/core/domain/settings.js';
import { createApp } from '../../src/app.js';
import type { Container } from '../../src/container.js';
import { DesktopDoor } from '../../src/remote/desktop-door.js';
import { PasswordFile } from '../../src/remote/password.js';
import type { RemoteAccessBody } from '../../src/routes/remote-access.js';
import { FAST, from, makeContainer, PASSWORD } from '../remote/helpers.js';

// `/api/remote-access`: the desktop app's switch. Turned on only with an OK at this machine; a device that came in
// through the door can read it and turn it off, nothing else.

const json = { 'Content-Type': 'application/json' };
let dir: string;
let container: Container;
let desktop: Hono;
/** The app the door built last: what a phone talks to. */
let phone: Hono | null;
let asked: string[];
let answer: { ok: true } | { ok: false; reason: string };
let listening: { hostname?: string; port?: number }[];
let present: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'otherbench-remote-routes-'));
  asked = [];
  answer = { ok: true };
  listening = [];
  present = ['192.168.1.20', '172.20.0.1'];
  phone = null;
  container = { ...makeContainer(), hostConfirm: { confirm: async (text: string) => (asked.push(text), answer) } };
  // A listener that binds nothing: the route tests drive both apps in process.
  const startServer = ((options: { hostname?: string; port?: number }, onListen?: (info: never) => void) => {
    const entry = { hostname: options.hostname, port: options.port };
    listening.push(entry);
    queueMicrotask(() => onListen?.({} as never));
    return { close: () => listening.splice(listening.indexOf(entry), 1) };
  }) as unknown as typeof nodeServe;
  desktop = createApp(container, { token: 'desk', corsOrigins: ['http://tauri.localhost'] });
  container.remoteDoor = new DesktopDoor({
    settings: container.store.settings,
    sessionRepo: container.store.remoteSessions,
    secretsPath: join(dir, 'secrets.json'),
    nodeName: () => 'Megabyte',
    buildApp: (remote, port) => {
      phone = createApp(container, { remote, hostCheckPort: () => port, terminals: false, corsOrigins: [], viaDoor: true });
      return { app: phone, detach: () => {} };
    },
    startServer,
    addresses: () => present,
    log: () => {},
  });
});
afterEach(() => {
  container.remoteDoor?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The desktop app's own window: its token and its origin. */
const desk = (method: string, path: string, body?: unknown) =>
  desktop.request(path, { method, headers: { Authorization: 'Bearer desk', Origin: 'http://tauri.localhost', ...(body !== undefined ? json : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const status = async (): Promise<RemoteAccessBody> => (await (await desk('GET', '/api/remote-access')).json()) as RemoteAccessBody;
const setPassword = () => new PasswordFile(join(dir, 'login.json'), Date.now, FAST).write(PASSWORD);

/** A phone's request: through the door's app, from its address, with the door's Host. */
const viaPhone = (method: string, path: string, cookie: string | null, body?: unknown) =>
  phone!.request(
    path,
    { method, headers: { Host: '192.168.1.20:4747', ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? json : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) },
    from('192.168.1.99')
  );
async function phoneSignIn(): Promise<string> {
  const res = await viaPhone('POST', '/api/auth/login', null, { password: PASSWORD, remember: true });
  expect(res.status).toBe(200);
  return res.headers.getSetCookie().find((c) => c.startsWith('__Host-otherbench_session='))!.split(';')[0]!;
}

describe('/api/remote-access at this machine', () => {
  it('is off to start with, and lists this machine\'s addresses with the home network first', async () => {
    expect(await status()).toMatchObject({ available: true, enabled: false, state: 'off', hasPassword: false, port: 4747, chosenAddress: null, addresses: ['192.168.1.20', '172.20.0.1'], url: null, devices: [] });
    expect((await desktop.request('/api/remote-access')).status).toBe(401);
  });

  it('needs a password before it can be turned on, and nobody is asked until there is one', async () => {
    const res = await desk('PUT', '/api/remote-access', { enabled: true });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ kind: 'no_password' });
    expect(asked).toEqual([]);

    expect((await desk('POST', '/api/remote-access/password', { next: 'too short' })).status).toBe(400);
    const set = await desk('POST', '/api/remote-access/password', { next: PASSWORD });
    expect(set.status).toBe(200);
    expect(await set.json()).toMatchObject({ hasPassword: true, enabled: false });
  });

  it('turns on only with an OK in the desktop app\'s own dialog, then listens on the home address', async () => {
    await setPassword();
    answer = { ok: false, reason: 'You pressed Cancel.' };
    const no = await desk('PUT', '/api/remote-access', { enabled: true });
    expect(no.status).toBe(403);
    expect(await no.json()).toMatchObject({ kind: 'not_confirmed' });
    expect(asked).toEqual([REMOTE_ACCESS_CONFIRM_TEXT]);
    expect(container.store.settings.get().remoteAccess).toBe(false);
    expect(listening).toEqual([]);

    answer = { ok: true };
    const yes = await desk('PUT', '/api/remote-access', { enabled: true });
    expect(yes.status).toBe(200);
    const body = (await yes.json()) as RemoteAccessBody;
    // "Pick for me" was settled into the home address at that moment.
    expect(body).toMatchObject({ enabled: true, state: 'on', url: 'https://192.168.1.20:4747', chosenAddress: '192.168.1.20' });
    expect(body.pairing).toBe(`otherbench://connect?url=${encodeURIComponent('https://192.168.1.20:4747')}&pin=${body.pin}`);
    // One private address, never every interface.
    expect(listening).toEqual([{ hostname: '192.168.1.20', port: 4747 }]);
  });

  it("can't be turned on where there is no desktop app to ask, or while a model may be at the screen", async () => {
    await setPassword();
    const { hostConfirm: _gone, ...headless } = container;
    const app = createApp({ ...headless }, { token: 'desk' });
    const res = await app.request('/api/remote-access', { method: 'PUT', headers: { Authorization: 'Bearer desk', ...json }, body: JSON.stringify({ enabled: true }) });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ kind: 'desktop_app_only' });

    const busy = createApp({ ...container, computer: { mayBeInControl: () => true } as never }, { token: 'desk' });
    // Reads still work for the desktop window; the switch-on is refused before anyone is asked.
    const refused = await busy.request('/api/remote-access', { method: 'PUT', headers: { Authorization: 'Bearer desk', Origin: 'http://tauri.localhost', ...json }, body: JSON.stringify({ enabled: true }) });
    expect(refused.status).toBe(403);
    expect(asked).toEqual([]);
  });

  it('moves to another port or address without asking again, and refuses a public address', async () => {
    await setPassword();
    await desk('PUT', '/api/remote-access', { enabled: true });
    asked = [];
    const moved = (await (await desk('PUT', '/api/remote-access', { port: 5000, address: '172.20.0.1' })).json()) as RemoteAccessBody;
    expect(moved).toMatchObject({ state: 'on', url: 'https://172.20.0.1:5000', chosenAddress: '172.20.0.1' });
    expect(listening).toEqual([{ hostname: '172.20.0.1', port: 5000 }]);
    expect(asked).toEqual([]);

    for (const address of ['0.0.0.0', '8.8.8.8', '192.168.1', 'pc.example', '192.168.1.999']) {
      expect((await desk('PUT', '/api/remote-access', { address })).status, address).toBe(400);
    }
    for (const port of [80, 70000, 4747.5, '4747']) {
      expect((await desk('PUT', '/api/remote-access', { port })).status, String(port)).toBe(400);
    }
    // "Pick for me" settles into the likeliest address there and then.
    expect((await (await desk('PUT', '/api/remote-access', { address: null })).json()) as RemoteAccessBody).toMatchObject({ url: 'https://192.168.1.20:5000', chosenAddress: '192.168.1.20' });
  });

  it('follows a new address on the same network, and never opens on another network', async () => {
    await setPassword();
    await desk('PUT', '/api/remote-access', { enabled: true });
    // The router hands out another address on the home network.
    present = ['192.168.1.57', '172.20.0.1'];
    await container.remoteDoor!.apply(true);
    expect(await status()).toMatchObject({ state: 'on', url: 'https://192.168.1.57:4747', chosenAddress: '192.168.1.57' });
    // The laptop is carried to a cafe: private addresses there too, but not that network.
    present = ['192.168.43.12', '10.0.0.5'];
    await container.remoteDoor!.apply(true);
    const away = await status();
    expect(away).toMatchObject({ state: 'waiting', url: null, chosenAddress: '192.168.1.57' });
    expect(listening).toEqual([]);
    // Home again.
    present = ['192.168.1.57'];
    await container.remoteDoor!.apply(true);
    expect(await status()).toMatchObject({ state: 'on', url: 'https://192.168.1.57:4747' });
  });

  it("isn't turned on or given a password by something that holds the token but isn't the desktop window", async () => {
    await setPassword();
    const other = (method: string, path: string, body: unknown) => desktop.request(path, { method, headers: { Authorization: 'Bearer desk', ...json }, body: JSON.stringify(body) });
    const on = await other('PUT', '/api/remote-access', { enabled: true });
    expect(on.status).toBe(403);
    expect(await on.json()).toMatchObject({ kind: 'desktop_app_only' });
    expect((await other('POST', '/api/remote-access/password', { next: 'a whole new password' })).status).toBe(403);
    expect(asked).toEqual([]);
    expect(container.store.settings.get().remoteAccess).toBe(false);
  });

  it('lists the devices signed in through it and signs one out', async () => {
    await setPassword();
    await desk('PUT', '/api/remote-access', { enabled: true });
    const cookie = await phoneSignIn();
    const { devices } = await status();
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ address: '192.168.1.99', remember: true });
    expect((await desk('DELETE', `/api/remote-access/devices/${devices[0]!.id}`)).status).toBe(204);
    expect((await viaPhone('GET', '/api/chats', cookie)).status).toBe(401);
    expect((await status()).devices).toEqual([]);
    expect((await desk('DELETE', `/api/remote-access/devices/${devices[0]!.id}`)).status).toBe(404);
  });

  it('turning it off stops listening and signs every device out', async () => {
    await setPassword();
    await desk('PUT', '/api/remote-access', { enabled: true });
    await phoneSignIn();
    const off = (await (await desk('PUT', '/api/remote-access', { enabled: false })).json()) as RemoteAccessBody;
    expect(off).toMatchObject({ enabled: false, state: 'off', url: null, devices: [] });
    expect(listening).toEqual([]);
    expect(container.store.remoteSessions.count()).toBe(0);
  });
});

describe('/api/remote-access through the door', () => {
  let cookie: string;
  beforeEach(async () => {
    await setPassword();
    await desk('PUT', '/api/remote-access', { enabled: true });
    cookie = await phoneSignIn();
    asked = [];
  });

  it('can be read by a signed-in device, without the list of devices', async () => {
    expect((await viaPhone('GET', '/api/remote-access', null)).status).toBe(401);
    const body = (await (await viaPhone('GET', '/api/remote-access', cookie)).json()) as RemoteAccessBody;
    expect(body).toMatchObject({ enabled: true, state: 'on', devices: [] });
  });

  it("can't be moved, given a password or have devices signed out from there, even claiming to be the desktop window", async () => {
    const forged = { Origin: 'http://tauri.localhost', Authorization: 'Bearer desk' };
    for (const body of [{ port: 5000 }, { address: '172.20.0.1' }, { enabled: true }]) {
      const res = await viaPhone('PUT', '/api/remote-access', cookie, body);
      expect(res.status, JSON.stringify(body)).toBe(body.enabled === true ? 200 : 403);
    }
    expect((await viaPhone('POST', '/api/remote-access/password', cookie, { next: 'a whole new password' })).status).toBe(403);
    expect((await viaPhone('DELETE', '/api/remote-access/devices/x', cookie)).status).toBe(403);
    // The desktop app's token and origin are nothing on this listener.
    const res = await phone!.request('/api/remote-access/password', { method: 'POST', headers: { Host: '192.168.1.20:4747', ...forged, ...json }, body: JSON.stringify({ next: 'a whole new password' }) }, from('192.168.1.99'));
    expect([401, 403]).toContain(res.status);
    expect(container.store.settings.get()).toMatchObject({ remoteAccessPort: 4747, remoteAccessAddress: '192.168.1.20' });
    expect(asked).toEqual([]);
  });

  it("can watch the model's browser but not drive it, show it or wipe its profile", async () => {
    for (const [method, path] of [['POST', '/api/chats/c1/browser/input'], ['POST', '/api/chats/c1/browser/show'], ['DELETE', '/api/browser/profile']] as const) {
      const res = await viaPhone(method, path, cookie, method === 'POST' ? {} : undefined);
      expect(res.status, path).toBe(403);
      expect(await res.json()).toMatchObject({ kind: 'desktop_app_only' });
    }
  });

  it("can't turn it on once it is off: only this machine can", async () => {
    await desk('PUT', '/api/remote-access', { enabled: false });
    // The door's app is gone with the listener; a request that still reached it would be refused all the same.
    const res = await viaPhone('PUT', '/api/remote-access', cookie, { enabled: true });
    expect([401, 403]).toContain(res.status);
    expect(container.store.settings.get().remoteAccess).toBe(false);
    expect(asked).toEqual([]);
  });

  it('can turn it off, which closes the listener a moment after the answer goes out', async () => {
    const res = await viaPhone('PUT', '/api/remote-access', cookie, { enabled: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ enabled: false });
    expect(container.store.settings.get().remoteAccess).toBe(false);
    await expect.poll(() => listening.length, { timeout: 3_000 }).toBe(0);
    expect(container.store.remoteSessions.count()).toBe(0);
  });
});
