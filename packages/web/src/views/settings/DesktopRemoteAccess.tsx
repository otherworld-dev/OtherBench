import qrcode from 'qrcode-generator';
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { ApiError, api, type RemoteAccessStatus } from '../../state/api.js';

/** How often the panel reads the state again while it is open: the address can come and go, and devices sign in. */
export const REMOTE_ACCESS_REFRESH_MS = 5_000;

const errorText = (err: unknown): string => (err instanceof ApiError || err instanceof Error ? err.message : String(err));

/** The QR code as an SVG: dark squares on white with a quiet border, so a phone camera reads it on the dark theme. */
export function QrCode({ text, label }: { text: string; label: string }): JSX.Element {
  const { size, path } = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 4} ${r + 4}h1v1h-1z`;
    return { size: n + 8, path: d };
  }, [text]);
  return (
    <svg role="img" aria-label={label} data-testid="remote-access-qr" viewBox={`0 0 ${size} ${size}`} width={220} height={220} shapeRendering="crispEdges" className="rounded">
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

const STATE_TEXT: Record<RemoteAccessStatus['state'], string> = { off: 'Off', on: 'On', waiting: 'Waiting', error: "Couldn't start" };

/**
 * Settings → Remote access in the desktop app (docs/features/remote-access-desktop.md): the switch that lets phones
 * and other devices sign in to OtherBench on this computer, the password they sign in with, the address and port it
 * listens on, the QR code the Android app scans, and the devices signed in. Turning it on asks for an OK in a window
 * the desktop app shows on this computer (the server asks the shell; this page can't answer it).
 */
export function DesktopRemoteAccess(): JSX.Element {
  const [status, setStatus] = useState<RemoteAccessStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [password, setPassword] = useState('');
  const [passwordNote, setPasswordNote] = useState<string | null>(null);
  const [port, setPort] = useState('');
  const [copied, setCopied] = useState(false);
  const [showQr, setShowQr] = useState(false);

  /** Why the last read failed; cleared by the next one that works. */
  const [loadError, setLoadError] = useState<string | null>(null);
  /** Counts changes made here, so a read that was sent before one can't put the older state back. */
  const changes = useRef(0);

  const load = useCallback((): Promise<void> => {
    const sentAt = changes.current;
    return api.remoteAccess.status().then(
      (s) => {
        setLoadError(null);
        if (sentAt === changes.current) setStatus(s);
      },
      (err: unknown) => setLoadError(`Couldn't read remote access: ${errorText(err)}`)
    );
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), REMOTE_ACCESS_REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  async function run(work: () => Promise<RemoteAccessStatus | void>, failed: string): Promise<boolean> {
    setBusy(true);
    setError(null);
    changes.current += 1;
    try {
      const next = await work();
      changes.current += 1;
      if (next) setStatus(next);
      else await load();
      return true;
    } catch (err) {
      setError(`${failed}: ${errorText(err)}`);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function toggle(on: boolean): Promise<void> {
    setAsking(on);
    await run(() => api.remoteAccess.change({ enabled: on }), on ? "It wasn't turned on" : "Couldn't turn it off");
    setAsking(false);
    if (!on) setShowQr(false);
  }

  async function savePassword(): Promise<void> {
    setPasswordNote(null);
    const changing = status?.hasPassword === true;
    if (await run(() => api.remoteAccess.setPassword(password), "Couldn't set the password")) {
      setPassword('');
      setPasswordNote(changing ? 'Password changed. Every device has to sign in again.' : 'Password set.');
    }
  }

  async function savePort(): Promise<void> {
    const n = Number(port);
    if (await run(() => api.remoteAccess.change({ port: n }), "Couldn't change the port")) setPort('');
  }

  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2_000);
    } catch {
      setError("Couldn't copy the address. Select it and copy it by hand.");
    }
  }

  if (status === null) return <p className="text-sm text-[var(--text-muted)]">{loadError ?? 'Loading…'}</p>;
  if (!status.available) return <p className="text-sm text-[var(--text-muted)]">This OtherBench is already a sign-in server, so there is nothing to switch here.</p>;

  const picked = status.chosenAddress ?? status.addresses[0] ?? null;
  const portNumber = Number(port);
  const portOk = port !== '' && Number.isInteger(portNumber) && portNumber >= 1024 && portNumber <= 65535 && portNumber !== status.port;

  return (
    <div className="max-w-2xl space-y-6 text-sm" data-testid="desktop-remote-access">
      <section className="space-y-2">
        <h3 className="label-caps">Remote access</h3>
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            data-testid="remote-access-switch"
            checked={status.enabled}
            disabled={busy || (!status.enabled && !status.hasPassword)}
            onChange={(e) => void toggle(e.target.checked)}
            className="mt-1 size-4"
          />
          <span>
            <span className="font-medium">Let phones and other devices use OtherBench on this computer</span>
            <span className="block text-xs text-[var(--text-muted)]">
              They sign in with the password below and then see the same chats as here. OtherBench listens on this computer's own network address only, so it is reachable from your
              home network (and through a VPN into it), not from the internet unless your router sends a port here. Off by default.
            </span>
          </span>
        </label>
        <p data-testid="remote-access-state">
          <span className="font-medium">{STATE_TEXT[status.state]}</span>
          {status.state === 'on' && status.url && <> · listening on {status.url}</>}
        </p>
        {!status.enabled && !status.hasPassword && <p className="text-xs text-[var(--warn)]">Set a password first.</p>}
        {asking && (
          <p data-testid="remote-access-asking" className="text-xs text-[var(--warn)]">
            OtherBench is asking you to confirm this in a window on this computer. It only turns on if you press OK there.
          </p>
        )}
        {status.enabled && status.problem && (
          <p role="alert" className="text-[var(--danger)]">
            {status.problem}
          </p>
        )}
        {(error ?? loadError) && (
          <p role="alert" className="text-[var(--danger)]">
            {error ?? loadError}
          </p>
        )}
      </section>

      <section className="space-y-2">
        <h3 className="label-caps">Password</h3>
        <p className="text-xs text-[var(--text-muted)]">
          {status.hasPassword ? 'A password is set. Changing it signs every device out.' : 'What a device types to sign in. At least 12 characters.'}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="password"
            aria-label={status.hasPassword ? 'New password' : 'Password'}
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-72 rounded border border-[var(--border)] bg-[var(--bg-raised)] px-2 py-1.5"
          />
          <button type="button" className="btn px-3 py-1.5" disabled={busy || [...password].length < 12} onClick={() => void savePassword()}>
            {status.hasPassword ? 'Change password' : 'Set password'}
          </button>
        </div>
        {passwordNote && <p className="text-xs text-[var(--text-muted)]">{passwordNote}</p>}
      </section>

      <section className="space-y-2">
        <h3 className="label-caps">Address</h3>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2">
            This computer's address
            <select
              aria-label="This computer's address"
              value={status.chosenAddress ?? ''}
              disabled={busy}
              onChange={(e) => void run(() => api.remoteAccess.change({ address: e.target.value === '' ? null : e.target.value }), "Couldn't change the address")}
              className="rounded border border-[var(--border)] bg-[var(--bg-raised)] px-2 py-1.5"
            >
              <option value="">Pick for me{status.addresses[0] ? ` (${status.addresses[0]})` : ''}</option>
              {status.addresses.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
              {status.chosenAddress !== null && !status.addresses.includes(status.chosenAddress) && <option value={status.chosenAddress}>{status.chosenAddress} (not here now)</option>}
            </select>
          </label>
          <label className="flex items-center gap-2">
            Port
            <input
              type="number"
              aria-label="Port"
              min={1024}
              max={65535}
              placeholder={String(status.port)}
              value={port}
              onChange={(e) => setPort(e.target.value)}
              className="w-24 rounded border border-[var(--border)] bg-[var(--bg-raised)] px-2 py-1.5"
            />
          </label>
          <button type="button" className="btn px-3 py-1.5" disabled={busy || !portOk} onClick={() => void savePort()}>
            Change port
          </button>
        </div>
        <p className="text-xs text-[var(--text-muted)]">
          If this computer's address changes, the new one shows here: type it into the phone app's settings, or scan the QR code again. A fixed address for this computer in your
          router avoids that.
        </p>
        {status.state === 'on' && status.url && status.pairing ? (
          <div className="space-y-2">
            <p className="flex flex-wrap items-center gap-2">
              <span>Address for the phone:</span>
              <code data-testid="remote-access-url" className="font-mono text-xs">
                {status.url}
              </code>
              <button type="button" className="btn px-3 py-1.5" onClick={() => void copy(status.url!)}>
                {copied ? 'Copied' : 'Copy'}
              </button>
              <button type="button" className="btn px-3 py-1.5" aria-pressed={showQr} onClick={() => setShowQr((v) => !v)}>
                {showQr ? 'Hide QR code' : 'Show QR code'}
              </button>
            </p>
            {showQr && (
              <div className="space-y-1">
                <QrCode text={status.pairing} label="QR code for the OtherBench phone app" />
                <p className="text-xs text-[var(--text-muted)]">
                  In the OtherBench Android app, open its settings and press Scan QR code. It holds this address and the fingerprint of this computer's key, not the password.
                </p>
              </div>
            )}
          </div>
        ) : (
          picked && (
            <p className="text-xs text-[var(--text-muted)]">
              When it is on, the address for the phone will be https://{picked}:{status.port}.
            </p>
          )
        )}
      </section>

      <section className="space-y-2">
        <h3 className="label-caps">Signed-in devices</h3>
        {status.devices.length === 0 ? (
          <p className="text-[var(--text-muted)]">No device is signed in.</p>
        ) : (
          <ul className="divide-y divide-[var(--border)] rounded border border-[var(--border)]" aria-label="Signed-in devices">
            {status.devices.map((d) => (
              <li key={d.id} className="flex items-start justify-between gap-3 px-3 py-2">
                <div className="min-w-0 space-y-0.5">
                  <p className="font-medium">{d.deviceLabel}</p>
                  <p className="text-xs text-[var(--text-muted)]">
                    {d.address ?? 'unknown address'} · signed in {new Date(d.createdAt).toLocaleString()} · last seen {new Date(d.lastSeenAt).toLocaleString()}
                  </p>
                </div>
                <button type="button" className="btn px-3 py-1.5" disabled={busy} onClick={() => void run(() => api.remoteAccess.signOutDevice(d.id), "Couldn't sign that device out")}>
                  Sign out
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
