import { X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import type { Container } from '../../src/container.js';
import { DesktopDoor, pairingLink } from '../../src/remote/desktop-door.js';
import { PasswordFile } from '../../src/remote/password.js';
import { pinOf } from '../../src/remote/pinned-tls.js';
import { FAST, from, makeContainer, PASSWORD, remoteFixture } from './helpers.js';

// Remote access from the desktop app: a second, https listener in the same process, with its own app in sign-in
// mode over the same container, opened and closed while the server runs.

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

interface Reply {
  status: number;
  body: string;
  cookie: string | null;
  pin: string;
}

/** A request over real TLS to the door, as the Android app makes it: the certificate isn't checked by a CA, its key's pin is read. */
function call(port: number, method: string, path: string, opts: { body?: unknown; cookie?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : null;
    const req = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        rejectUnauthorized: false,
        headers: { Host: `127.0.0.1:${port}`, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...(opts.cookie ? { Cookie: opts.cookie } : {}) },
      },
      (res) => {
        const der = (res.socket as import('node:tls').TLSSocket).getPeerCertificate(true).raw;
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            cookie: (res.headers['set-cookie'] ?? []).find((c) => c.startsWith('__Host-otherbench_session='))?.split(';')[0] ?? null,
            pin: pinOf(new X509Certificate(der).publicKey),
          })
        );
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

let dir: string;
let container: Container;
let desktopApp: Hono;
let door: DesktopDoor;
let port: number;
let present: string[];
let logs: string[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'otherbench-door-'));
  container = makeContainer();
  port = await freePort();
  present = ['127.0.0.1'];
  logs = [];
  // The address is settled when it is turned on (the route does that); here it is set as that would leave it.
  container.store.settings.update({ remoteAccessPort: port, remoteAccessAddress: '127.0.0.1' });
  // The desktop app's own app, token mode, made first as cli.ts does.
  desktopApp = createApp(container, { token: 'desk' });
  door = new DesktopDoor({
    settings: container.store.settings,
    sessionRepo: container.store.remoteSessions,
    secretsPath: join(dir, 'secrets.json'),
    nodeName: () => 'Megabyte',
    buildApp: (remote, doorPort) => ({ app: createApp(container, { remote, hostCheckPort: () => doorPort, terminals: false, corsOrigins: [], viaDoor: true }), detach: () => {} }),
    addresses: () => present,
    log: (line) => logs.push(line),
    recheckMs: 20,
  });
  container.remoteDoor = door;
});
afterEach(() => {
  door.close();
  rmSync(dir, { recursive: true, force: true });
});

const setPassword = () => new PasswordFile(join(dir, 'login.json'), Date.now, FAST).write(PASSWORD);
const refused = (): Promise<boolean> =>
  call(port, 'GET', '/api/health').then(
    () => false,
    () => true
  );

describe('DesktopDoor', () => {
  it('is off until the setting is on, and listens on nothing', async () => {
    await door.apply();
    expect(door.status()).toMatchObject({ enabled: false, state: 'off', url: null, pin: null, pairing: null, hasPassword: false, port });
    expect(await refused()).toBe(true);
  });

  it("doesn't start without a password, and says so", async () => {
    container.store.settings.update({ remoteAccess: true });
    await door.apply();
    expect(door.status()).toMatchObject({ enabled: true, state: 'error', problem: 'Set a password first.', url: null });
    expect(await refused()).toBe(true);
  });

  it('opens an https listener with its own sign-in, on the same chats, and tells the pin of its key', async () => {
    await setPassword();
    container.store.settings.update({ remoteAccess: true });
    await door.apply();
    const status = door.status();
    expect(status).toMatchObject({ state: 'on', problem: null, url: `https://127.0.0.1:${port}`, hasPassword: true });
    expect(status.pairing).toBe(pairingLink(`https://127.0.0.1:${port}`, status.pin!));

    const health = await call(port, 'GET', '/api/health');
    expect(health.status).toBe(200);
    // What a device pins is the key the listener really serves.
    expect(health.pin).toBe(status.pin);

    // No way in without signing in, and the desktop app's token is nothing here.
    expect((await call(port, 'GET', '/api/chats')).status).toBe(401);
    const login = await call(port, 'POST', '/api/auth/login', { body: { password: PASSWORD, remember: true } });
    expect(login.status).toBe(200);
    expect(login.cookie).not.toBeNull();
    container.store.chats.create({ id: 'c1', title: 'From the desktop', profileId: 'p', headMessageId: null, workspaceRoot: null, pinned: false, archivedAt: null });
    const chats = await call(port, 'GET', '/api/chats', { cookie: login.cookie! });
    expect(chats.status).toBe(200);
    expect(chats.body).toContain('From the desktop');
    // No terminals through the door.
    expect(JSON.parse((await call(port, 'GET', '/api/terminal/status', { cookie: login.cookie! })).body)).toMatchObject({ available: false });
  });

  it('a request through the door is never "at this machine", while the desktop app\'s own still is', async () => {
    await setPassword();
    container.store.settings.update({ remoteAccess: true });
    await door.apply();
    const login = await call(port, 'POST', '/api/auth/login', { body: { password: PASSWORD } });
    // Release commands are told only at this machine.
    expect((await call(port, 'GET', '/api/release-commands', { cookie: login.cookie! })).status).toBe(403);
    expect((await desktopApp.request('/api/release-commands', { headers: { Authorization: 'Bearer desk' } })).status).not.toBe(403);
  });

  it('an add-on asked through the door is told the request is not at this machine, though it gets a copy of it', async () => {
    // An add-on brings its own Hono and is handed a copy of the request, with a context of its own.
    const addon = new Hono();
    addon.get('/who', (c) => c.json({ here: container.atThisMachine?.(c) ?? null }));
    const withAddon: Container = { ...container, addons: [{ id: 'demo', status: 'loaded', routes: addon }] as never };
    const desk = createApp(withAddon, { token: 'desk' });
    const fx = await remoteFixture();
    const phone = createApp(withAddon, { remote: fx.remote, terminals: false, corsOrigins: [], viaDoor: true });
    expect(await (await desk.request('/api/addons/demo/who', { headers: { Authorization: 'Bearer desk' } })).json()).toEqual({ here: true });
    const login = await phone.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) }, from('192.168.1.99'));
    const cookie = login.headers.getSetCookie().find((c) => c.startsWith('__Host-otherbench_session='))!.split(';')[0]!;
    expect(await (await phone.request('/api/addons/demo/who', { headers: { Cookie: cookie } }, from('192.168.1.99'))).json()).toEqual({ here: false });
    // The desktop app's own requests are unchanged by the second app having been made.
    expect(await (await desk.request('/api/addons/demo/who', { headers: { Authorization: 'Bearer desk' } })).json()).toEqual({ here: true });
    fx.cleanup();
  });

  it('turning it off closes the listener and signs every device out', async () => {
    await setPassword();
    container.store.settings.update({ remoteAccess: true });
    await door.apply();
    await call(port, 'POST', '/api/auth/login', { body: { password: PASSWORD } });
    expect(container.store.remoteSessions.count()).toBe(1);
    container.store.settings.update({ remoteAccess: false });
    await door.turnOff();
    expect(door.status()).toMatchObject({ enabled: false, state: 'off', url: null });
    expect(container.store.remoteSessions.count()).toBe(0);
    expect(await refused()).toBe(true);
    // And on again: same key, so the same pin.
    container.store.settings.update({ remoteAccess: true });
    await door.apply();
    expect(door.status().state).toBe('on');
  });

  it('waits for an address that isn\'t there, starts when it comes, and keeps the pin when the address changes', async () => {
    await setPassword();
    present = [];
    container.store.settings.update({ remoteAccess: true });
    await door.apply();
    expect(door.status()).toMatchObject({ state: 'waiting', url: null });
    expect(door.status().problem).toContain("doesn't have the address 127.0.0.1");
    present = ['127.0.0.1'];
    await expect.poll(() => door.status().state, { timeout: 3_000 }).toBe('on');
    const pin = door.status().pin;

    // An address chosen in Settings that this machine doesn't have: it waits for that one, and never falls back.
    container.store.settings.update({ remoteAccessAddress: '192.168.77.77' });
    await door.apply();
    expect(door.status()).toMatchObject({ state: 'waiting', chosenAddress: '192.168.77.77' });
    expect(door.status().problem).toContain('192.168.77.77');
    expect(await refused()).toBe(true);
    container.store.settings.update({ remoteAccessAddress: '127.0.0.1' });
    await door.apply();
    expect(door.status()).toMatchObject({ state: 'on', pin });
  });

  it('with no address settled it waits to be given one, and settling picks the likeliest', async () => {
    await setPassword();
    container.store.settings.update({ remoteAccess: true, remoteAccessAddress: null });
    await door.apply();
    expect(door.status()).toMatchObject({ state: 'waiting', problem: "Choose this computer's address." });
    expect(door.settle()).toBe('127.0.0.1');
    expect(container.store.settings.get().remoteAccessAddress).toBe('127.0.0.1');
    await door.apply();
    expect(door.status().state).toBe('on');
  });

  it('closed while it is starting, nothing is left listening', async () => {
    await setPassword();
    container.store.settings.update({ remoteAccess: true });
    const starting = door.apply();
    door.close();
    await starting;
    expect(await refused()).toBe(true);
  });

  it('says so when the port is taken, and starts on another', async () => {
    await setPassword();
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(port, '127.0.0.1', resolve));
    try {
      container.store.settings.update({ remoteAccess: true });
      await door.apply();
      expect(door.status()).toMatchObject({ state: 'error', problem: `Port ${port} is already in use on this computer. Pick another port.` });
      // The 15 s look doesn't try the same start again, or log it again; a change in Settings would.
      const tries = () => logs.filter((l) => l.includes("didn't start")).length;
      expect(tries()).toBe(1);
      await door.apply(true);
      await door.apply(true);
      expect(tries()).toBe(1);
      await door.apply();
      expect(tries()).toBe(2);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
    const other = await freePort();
    container.store.settings.update({ remoteAccessPort: other });
    await door.apply();
    expect(door.status()).toMatchObject({ state: 'on', url: `https://127.0.0.1:${other}` });
  });
});
