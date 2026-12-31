import { createServer as createHttpsServer } from 'node:https';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { serve as nodeServe } from '@hono/node-server';
import type { RemoteSessionRepo, SettingsRepo } from '@otherbench/core/ports/store.js';
import type { Hono } from 'hono';
import { LOGIN_FILE, REMOTE_ACCESS_DIR } from '../own-folders.js';
import { createRemoteAccess, type RemoteAccess } from './index.js';
import { PasswordFile, passwordProblem } from './password.js';
import { loadOrCreatePinnedTls } from './pinned-tls.js';

/** How often the door looks at this machine's addresses again: one it waits for may have come, or the one it uses gone. */
export const DOOR_RECHECK_MS = 15_000;

export type DoorState = 'off' | 'on' | 'waiting' | 'error';

/** What Settings → Remote access shows in the desktop app (`GET /api/remote-access`). */
export interface DoorStatus {
  /** The switch (`AppSettings.remoteAccess`). */
  enabled: boolean;
  /** `on`: listening. `waiting`: on, but the address isn't on this machine now. `error`: on, but it couldn't start. */
  state: DoorState;
  /** Why it is `waiting` or in `error`. */
  problem: string | null;
  /** Whether a sign-in password has been set (`login.json`). */
  hasPassword: boolean;
  /** The address chosen in Settings; null lets OtherBench pick this machine's network address. */
  chosenAddress: string | null;
  /** This machine's private network addresses now, the likeliest first. */
  addresses: string[];
  port: number;
  /** While `on`: what a device types, `https://<address>:<port>`. */
  url: string | null;
  /** While `on`: the pin of the key, for the QR code. */
  pin: string | null;
  /** While `on`: what the QR code holds, `otherbench://connect?url=…&pin=…`. */
  pairing: string | null;
  /** While `on`: when the certificate ends. */
  certificateEnds: number | null;
}

export interface DoorRunning {
  remote: RemoteAccess;
  /** Ends whatever was started with the app (Web Push's listener). */
  detach: () => void;
}

export interface DesktopDoorOptions {
  settings: SettingsRepo;
  sessionRepo: RemoteSessionRepo;
  /** `<data dir>/secrets.json`: `login.json` and the key's folder sit beside it. */
  secretsPath: string;
  nodeName: () => string;
  /** Builds the phone-facing app for a started `remote`; `port` is the port it listens on. */
  buildApp: (remote: RemoteAccess, port: number) => { app: Hono; detach: () => void };
  startServer?: typeof nodeServe;
  /** This machine's addresses; tests hand in their own. */
  addresses?: () => string[];
  log?: (line: string) => void;
  recheckMs?: number;
}

const isPrivateV4 = (a: string): boolean => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);
/** A home network's 192.168 before a 10, before a 172 (where WSL, Docker and Hyper-V put their own adapters). */
const rank = (a: string): number => (a.startsWith('192.168.') ? 0 : a.startsWith('10.') ? 1 : 2);

/** This machine's private IPv4 addresses, the likeliest home-network one first. Never a public address. */
export function privateAddresses(): string[] {
  const found: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family === 'IPv4' && !info.internal && isPrivateV4(info.address)) found.push(info.address);
    }
  }
  return [...new Set(found)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, undefined, { numeric: true }));
}

/** Whether two IPv4 addresses are on the same /24, which is what a home router's network is. */
export function sameNetwork(a: string, b: string): boolean {
  return a.split('.').slice(0, 3).join('.') === b.split('.').slice(0, 3).join('.');
}

/** What the QR code holds: the address and the key's pin. Neither is a secret; the password still signs a device in. */
export function pairingLink(url: string, pin: string): string {
  return `otherbench://connect?url=${encodeURIComponent(url)}&pin=${encodeURIComponent(pin)}`;
}

/**
 * Remote access from the desktop app (docs/features/remote-access-desktop.md). The desktop app's server listens on
 * loopback for its own window; this opens a second listener in the same process, https on this machine's private
 * network address, with an app of its own in sign-in mode (`buildApp`). So a phone sees the same chats, and which
 * listener a request came in on, which no request can forge, decides what it may do. It opens and closes while the
 * server runs: nothing else restarts. Off by default (`AppSettings.remoteAccess`); the route that turns it on asks at
 * this machine first.
 *
 * It listens on one private address, never on every interface: the one chosen in Settings, "pick for me" being
 * settled into the likeliest home-network address when it is turned on (`settle`). While that address isn't there
 * (a laptop off its network) it waits and looks again every 15 s; it follows a new address on the same /24 (the
 * router handing out another), and never one on a different network.
 */
export class DesktopDoor {
  private readonly loginPath: string;
  private readonly httpsDir: string;
  private readonly startServer: typeof nodeServe;
  private readonly addresses: () => string[];
  private readonly log: (line: string) => void;
  private state: DoorState = 'off';
  private problem: string | null = null;
  private running: { server: ReturnType<typeof nodeServe>; door: DoorRunning; address: string; port: number; pin: string; notAfter: number } | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** What last failed to start (`address:port`), so the 15 s look doesn't try the same thing, and log it, for ever. */
  private failed: string | null = null;
  /** One change at a time: a second `apply` waits for the first. */
  private chain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly o: DesktopDoorOptions) {
    this.loginPath = join(dirname(o.secretsPath), LOGIN_FILE);
    this.httpsDir = join(dirname(o.secretsPath), REMOTE_ACCESS_DIR);
    this.startServer = o.startServer ?? nodeServe;
    this.addresses = o.addresses ?? privateAddresses;
    this.log = o.log ?? ((line) => console.error(line));
  }

  /** The running sign-in state, for the routes that list and sign out devices. Null while it isn't listening. */
  remote(): RemoteAccess | null {
    return this.running?.door.remote ?? null;
  }

  hasPassword(): boolean {
    try {
      return new PasswordFile(this.loginPath).read() !== null;
    } catch {
      return false;
    }
  }

  /** Sets (or changes) the sign-in password. Every signed-in device is signed out, as with `otherbench password`. */
  async setPassword(next: string): Promise<string | null> {
    const problem = passwordProblem(next);
    if (problem) return problem;
    await (this.running?.door.remote.passwords ?? new PasswordFile(this.loginPath)).write(next);
    this.log('[otherbench-server] the remote access password was set in the desktop app');
    return null;
  }

  status(): DoorStatus {
    const s = this.o.settings.get();
    const r = this.running;
    const url = r ? `https://${r.address}:${r.port}` : null;
    return {
      enabled: s.remoteAccess,
      state: this.state,
      problem: this.problem,
      hasPassword: this.hasPassword(),
      chosenAddress: s.remoteAccessAddress,
      addresses: this.addresses(),
      port: s.remoteAccessPort,
      url,
      pin: r?.pin ?? null,
      pairing: r && url ? pairingLink(url, r.pin) : null,
      certificateEnds: r?.notAfter ?? null,
    };
  }

  /**
   * Settles "pick for me" into an address, at the moment the person at this computer turns remote access on or
   * chooses it: the likeliest home-network address there is now. From then on that address (or another on the same
   * network, should the router hand out a new one) is the only place it listens, so a laptop carried to another
   * network doesn't open there. Returns the address, or null when this computer has none.
   */
  settle(): string | null {
    const s = this.o.settings.get();
    if (s.remoteAccessAddress !== null) return s.remoteAccessAddress;
    const picked = this.addresses()[0] ?? null;
    if (picked !== null) this.o.settings.update({ remoteAccessAddress: picked });
    return picked;
  }

  /** Brings the listener in line with the settings: opens, closes or moves it. Never throws; a failure is in `status()`. */
  apply(fromTimer = false): Promise<void> {
    this.chain = this.chain.then(() => this.reconcile(fromTimer)).catch((err: unknown) => this.log(`[otherbench-server] remote access: ${err instanceof Error ? err.message : String(err)}`));
    return this.chain;
  }

  /** Turned off by the person: the listener closes and every device is signed out. */
  async turnOff(): Promise<void> {
    const remote = this.running?.door.remote;
    if (remote) {
      remote.sessions.endAll();
      remote.devices.rotate();
    } else {
      for (const session of this.o.sessionRepo.list()) this.o.sessionRepo.delete(session.id);
    }
    await this.apply();
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stop();
  }

  private watch(on: boolean): void {
    if (on && !this.timer && !this.closed) {
      this.timer = setInterval(() => void this.apply(true), this.o.recheckMs ?? DOOR_RECHECK_MS);
      this.timer.unref?.();
    } else if (!on && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private stop(): void {
    const r = this.running;
    if (!r) return;
    this.running = null;
    r.door.detach();
    r.door.remote.close();
    const server = r.server as { close: () => void; closeAllConnections?: () => void };
    server.close();
    // Open event streams would otherwise keep the listener (and the port) alive.
    server.closeAllConnections?.();
    this.log(`[otherbench-server] remote access stopped listening on ${r.address}:${r.port}`);
  }

  private async reconcile(fromTimer: boolean): Promise<void> {
    if (this.closed) return;
    const s = this.o.settings.get();
    if (!s.remoteAccess) {
      this.stop();
      this.state = 'off';
      this.problem = null;
      this.failed = null;
      this.watch(false);
      return;
    }
    this.watch(true);
    const found = this.addresses();
    let address = s.remoteAccessAddress;
    if (address !== null && !found.includes(address)) {
      // The router handed this computer another address on the same network: follow it. Never onto another network.
      const chosen = address;
      const moved = found.find((a) => sameNetwork(a, chosen)) ?? null;
      if (moved !== null) {
        address = moved;
        this.o.settings.update({ remoteAccessAddress: moved });
        this.log(`[otherbench-server] remote access: this computer's address changed from ${chosen} to ${moved}`);
      }
    }
    if (address === null || !found.includes(address)) {
      this.stop();
      this.state = 'waiting';
      this.problem =
        address === null
          ? "Choose this computer's address."
          : `This computer doesn't have the address ${address} now, or another on that network. Remote access starts when it does, or pick another address.`;
      return;
    }
    const port = s.remoteAccessPort;
    if (this.running && this.running.address === address && this.running.port === port) return;
    this.stop();
    if (!this.hasPassword()) {
      this.state = 'error';
      this.problem = 'Set a password first.';
      return;
    }
    // The same start that just failed isn't tried again every 15 s; a change in Settings tries it at once.
    if (fromTimer && this.failed === `${address}:${port}`) return;
    try {
      const tls = loadOrCreatePinnedTls({ dir: this.httpsDir, names: [address], nodeName: this.o.nodeName() });
      const url = `https://${address}:${port}`;
      const remote = createRemoteAccess({
        publicUrls: [url],
        trustProxies: [],
        loginPath: this.loginPath,
        tls: { mode: 'pinned', notAfter: tls.notAfter, names: tls.names, pin: tls.pin },
        sessionRepo: this.o.sessionRepo,
        log: this.log,
      });
      let built: { app: Hono; detach: () => void };
      try {
        built = this.o.buildApp(remote, port);
      } catch (err) {
        remote.close();
        throw err;
      }
      let server: ReturnType<typeof nodeServe> | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          // TLS 1.2 is the floor, not 1.3: the Android app's own connections use the phone's TLS, which has no 1.3 before Android 10.
          server = this.startServer(
            { fetch: built.app.fetch, port, hostname: address, createServer: createHttpsServer, serverOptions: { key: tls.keyPem, cert: tls.certPem, minVersion: 'TLSv1.2' as const } },
            () => resolve()
          );
          (server as { once?: (event: string, fn: (err: Error) => void) => void }).once?.('error', reject);
        });
      } catch (err) {
        built.detach();
        remote.close();
        (server as { close?: () => void } | undefined)?.close?.();
        throw err;
      }
      // An error after it is listening is logged, never left unhandled.
      (server as { on?: (event: string, fn: (err: Error) => void) => void }).on?.('error', (err) => this.log(`[otherbench-server] remote access listener: ${err.message}`));
      this.failed = null;
      this.running = { server: server!, door: { remote, detach: built.detach }, address, port, pin: tls.pin, notAfter: tls.notAfter };
      this.state = 'on';
      this.problem = null;
      this.log(`[otherbench-server] remote access listening on ${url}${tls.createdKey ? ' with a new key: every device has to be set up again' : ''}`);
      // Closed while it was starting (the server shutting down): nothing is left listening.
      if (this.closed) this.stop();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      this.state = 'error';
      this.problem =
        code === 'EADDRINUSE'
          ? `Port ${port} is already in use on this computer. Pick another port.`
          : code === 'EACCES'
            ? `Windows wouldn't let OtherBench listen on port ${port}. Pick another port.`
            : `Couldn't start: ${err instanceof Error ? err.message : String(err)}`;
      this.failed = `${address}:${port}`;
      this.log(`[otherbench-server] remote access didn't start: ${this.problem}`);
    }
  }
}
