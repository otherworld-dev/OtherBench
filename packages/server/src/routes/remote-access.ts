import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { REMOTE_ACCESS_CONFIRM_TEXT, REMOTE_ACCESS_HOST_ONLY_REASON, remoteAccessNotConfirmedReason } from '@otherbench/core/domain/settings.js';
import type { AppSettings } from '@otherbench/core/ports/store.js';
import { fromTheDesktopApp } from '../computer/desktop-only.js';
import type { Container } from '../container.js';
import type { SignedInDevice } from '../remote/auth.js';
import type { DoorStatus } from '../remote/desktop-door.js';

/** `GET /api/remote-access`. */
export interface RemoteAccessBody extends DoorStatus {
  /** False where this server has no remote access to switch (it is itself a sign-in server). */
  available: boolean;
  /** The devices signed in through it, newest first. Only told at this machine. */
  devices: SignedInDevice[];
}

const NO_DESKTOP = 'Remote access can only be turned on in the OtherBench desktop app on this computer, which asks you to confirm it there. This OtherBench has no desktop app to ask.';
const IN_CONTROL = "OtherBench is controlling this computer (or may be), so it won't ask about remote access now. Stop computer use first.";
const ASKING = 'OtherBench is already asking about this on this computer. Answer that first.';
const isPrivateV4 = (a: string): boolean => /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))(\.\d{1,3}){2,3}$/.test(a) && a.split('.').length === 4 && a.split('.').every((p) => Number(p) <= 255);

/**
 * `/api/remote-access` (docs/features/remote-access-desktop.md): the desktop app's switch for letting phones and
 * other devices in (`DesktopDoor`). Mounted on both of the server's apps. On the desktop app's own (loopback) it
 * reads and changes everything, and a switch-on asks the person here in the desktop app's native dialog
 * (`container.hostConfirm`, a channel no HTTP client reaches) before anything is written. On the phone-facing app
 * (`viaDoor`) it can only be read and turned off: a signed-in phone can close the door behind it, never open it,
 * move it or set its password.
 */
export function remoteAccessRoutes(container: Container, viaDoor: boolean, desktopOrigins: readonly string[] = []): Hono {
  const app = new Hono();
  const limit = bodyLimit({ maxSize: 4 * 1024, onError: (c) => c.json({ error: 'Request too large.' }, 413) });
  let asking = false;

  const devices = (): SignedInDevice[] => {
    const remote = container.remoteDoor?.remote();
    if (!remote) return [];
    return remote.sessions
      .list(remote.passwords.epoch())
      .reverse()
      .map((s) => ({ id: s.id, deviceLabel: s.deviceLabel, address: s.address, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, expiresAt: s.expiresAt, remember: s.remember, current: false }));
  };

  const body = (): RemoteAccessBody => {
    const door = container.remoteDoor;
    if (!door) {
      return { available: false, enabled: false, state: 'off', problem: null, hasPassword: false, chosenAddress: null, addresses: [], port: 0, url: null, pin: null, pairing: null, certificateEnds: null, devices: [] };
    }
    return { available: true, ...door.status(), devices: viaDoor ? [] : devices() };
  };

  app.get('/', (c) => c.json(body()));

  app.put('/', limit, async (c) => {
    const door = container.remoteDoor;
    if (!door) return c.json({ error: 'This OtherBench has no remote access to switch.' }, 404);
    const input = (await c.req.json().catch(() => null)) as { enabled?: unknown; port?: unknown; address?: unknown } | null;
    if (input === null || typeof input !== 'object') return c.json({ error: 'Send the change as JSON.' }, 400);
    const patch: Partial<AppSettings> = {};
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== 'boolean') return c.json({ error: '"enabled" must be true or false.' }, 400);
      patch.remoteAccess = input.enabled;
    }
    if (input.port !== undefined) {
      const n = input.port;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1024 || n > 65535) return c.json({ error: 'The port must be a whole number from 1024 to 65535.' }, 400);
      patch.remoteAccessPort = n;
    }
    if (input.address !== undefined) {
      if (input.address !== null && (typeof input.address !== 'string' || !isPrivateV4(input.address))) {
        return c.json({ error: "The address must be one of this computer's private network addresses (192.168.x.x, 10.x.x.x or 172.16-31.x.x)." }, 400);
      }
      patch.remoteAccessAddress = input.address;
    }
    const current = container.store.settings.get();
    const turningOn = patch.remoteAccess === true && !current.remoteAccess;
    const turningOff = patch.remoteAccess === false && current.remoteAccess;
    // A device that came in through the door may close it, nothing else.
    if (viaDoor && (turningOn || patch.remoteAccessPort !== undefined || patch.remoteAccessAddress !== undefined)) {
      return c.json({ error: REMOTE_ACCESS_HOST_ONLY_REASON, kind: 'desktop_app_only' }, 403);
    }
    if (turningOn) {
      // The early refusal (forgeable, so not the boundary): it doesn't even claim to be the desktop app's window.
      if (!fromTheDesktopApp(c.req.header('Origin'), desktopOrigins)) return c.json({ error: REMOTE_ACCESS_HOST_ONLY_REASON, kind: 'desktop_app_only' }, 403);
      if (!door.hasPassword()) return c.json({ error: 'Set a password first.', kind: 'no_password' }, 400);
      const confirmer = container.hostConfirm;
      if (!confirmer) return c.json({ error: NO_DESKTOP, kind: 'desktop_app_only' }, 403);
      // Nobody is asked while a model may be at the screen.
      if (container.computer?.mayBeInControl() === true) return c.json({ error: IN_CONTROL, kind: 'desktop_only' }, 403);
      if (asking) return c.json({ error: ASKING, kind: 'already_asking' }, 409);
      asking = true;
      let answer: { ok: true } | { ok: false; reason: string };
      try {
        // The boundary: only the person's OK in the desktop app's own dialog on this machine.
        answer = await confirmer.confirm(REMOTE_ACCESS_CONFIRM_TEXT);
      } catch (err) {
        console.error('[otherbench-server] the desktop app could not ask about remote access:', err);
        answer = { ok: false, reason: "The desktop app couldn't ask." };
      } finally {
        asking = false;
      }
      if (answer.ok !== true) return c.json({ error: remoteAccessNotConfirmedReason(answer.reason), kind: 'not_confirmed' }, 403);
    }
    container.store.settings.update(patch);
    // "Pick for me" becomes an address now, while the person is at this computer, and stays that one.
    if (turningOn || patch.remoteAccessAddress === null) door.settle();
    if (turningOff && viaDoor) {
      // The answer goes out through the listener this closes, so it closes a moment later.
      setTimeout(() => void door.turnOff().then(() => container.events?.emit({ type: 'settings-changed' })), 200).unref?.();
      return c.json({ ...body(), enabled: false });
    }
    if (turningOff) await door.turnOff();
    else await door.apply();
    container.events?.emit({ type: 'settings-changed' });
    return c.json(body());
  });

  // The rest is this machine's alone: a phone changes the password with the current one (`/api/auth/password`)
  // and manages devices through `/api/auth/sessions`.
  app.post('/password', limit, async (c) => {
    const door = container.remoteDoor;
    if (!door || viaDoor || !fromTheDesktopApp(c.req.header('Origin'), desktopOrigins)) return c.json({ error: REMOTE_ACCESS_HOST_ONLY_REASON, kind: 'desktop_app_only' }, 403);
    const input = (await c.req.json().catch(() => null)) as { next?: unknown } | null;
    if (typeof input?.next !== 'string') return c.json({ error: 'Enter the new password.' }, 400);
    const problem = await door.setPassword(input.next);
    if (problem) return c.json({ error: problem }, 400);
    await door.apply();
    return c.json(body());
  });

  app.delete('/devices/:id', (c) => {
    const remote = container.remoteDoor?.remote();
    if (viaDoor) return c.json({ error: REMOTE_ACCESS_HOST_ONLY_REASON, kind: 'desktop_app_only' }, 403);
    if (!remote || !remote.sessions.endById(c.req.param('id'))) return c.json({ error: 'That device is already signed out.' }, 404);
    remote.log('[otherbench-server] a device was signed out from the desktop app');
    return c.body(null, 204);
  });

  return app;
}
