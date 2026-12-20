import { useState, type JSX } from 'react';
import { api, type AuthStatus } from '../../state/api.js';
import { useAuthStore } from '../../state/auth.js';
import { serverUrl } from '../../state/transport.js';
import { ChangePassword } from './ChangePassword.js';
import { SignedInDevices } from './SignedInDevices.js';

const date = (ms: number): string => new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });

type Remote = NonNullable<AuthStatus['remote']>;

function HttpsDetails({ remote }: { remote: Remote }): JSX.Element {
  const { tls, trustProxies } = remote;
  return (
    <div className="space-y-2">
      {tls.mode === 'auto' && (
        <>
          <p>
            OtherBench's own certificate, valid until {tls.notAfter !== undefined ? date(tls.notAfter) : 'unknown'}, for {(tls.names ?? []).join(', ')}.
          </p>
          <p>
            Its certificate authority's fingerprint (SHA-256): <code className="break-all font-mono text-xs">{tls.caFingerprint}</code>
          </p>
          <p>
            <a href={serverUrl('/otherbench-ca.crt')} download className="underline">
              Download OtherBench's certificate
            </a>{' '}
            to trust it on another device, and check its fingerprint against the one the server printed when it started.
          </p>
        </>
      )}
      {tls.mode === 'files' && <p>Your own certificate, valid until {tls.notAfter !== undefined ? date(tls.notAfter) : 'unknown'}.</p>}
      {tls.mode === 'pinned' && (
        <p>
          The OtherBench desktop app's own key, with a certificate valid until {tls.notAfter !== undefined ? date(tls.notAfter) : 'unknown'}. The Android app trusts this key from the QR
          code in the desktop app's Settings; a browser will warn that it doesn't know the certificate.
        </p>
      )}
      {tls.mode === 'proxy' && <p>An HTTPS proxy in front of OtherBench.</p>}
      {trustProxies.length > 0 && (
        <p>
          Trusted proxy addresses:{' '}
          {trustProxies.map((p, i) => (
            <span key={p}>
              {i > 0 && ', '}
              <code className="font-mono text-xs">{p}</code>
            </span>
          ))}
        </p>
      )}
    </div>
  );
}

/**
 * Through the desktop app's remote access (docs/features/remote-access-desktop.md): a signed-in device can turn it
 * off, which closes the door behind it and signs every device out. Only the desktop app on that computer turns it on.
 */
function TurnOff(): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function off(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.remoteAccess.change({ enabled: false });
      setDone(true);
    } catch (err) {
      setError(`Couldn't turn it off: ${err instanceof Error ? err.message : String(err)}`);
      setBusy(false);
    }
  }

  return (
    <section className="space-y-2">
      <h3 className="label-caps">Turn remote access off</h3>
      <p className="text-[var(--text-muted)]">
        Stops OtherBench on that computer answering phones and other devices, this one included, and signs every device out. It can only be turned on again in the OtherBench desktop app
        on that computer.
      </p>
      {done ? (
        <p>Remote access is off. This device can't reach OtherBench until it is turned on again.</p>
      ) : (
        <button type="button" disabled={busy} onClick={() => void off()} className="btn btn-danger min-h-11 px-3 py-1.5">
          Turn remote access off
        </button>
      )}
      {error && (
        <p role="alert" className="text-[var(--danger)]">
          {error}
        </p>
      )}
    </section>
  );
}

/**
 * Settings → Remote access (spec 2026-10-12-remote-access §5): only offered
 * in sign-in mode. How this device is signed in, the addresses OtherBench answers
 * on, how HTTPS works, the signed-in devices and Sign out everywhere.
 */
export function RemoteAccessPanel(): JSX.Element {
  const info = useAuthStore((s) => s.info);
  const signOutEverywhere = useAuthStore((s) => s.signOutEverywhere);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remote = info?.remote;
  const session = info?.session;

  async function everywhere(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await signOutEverywhere();
    } catch (err) {
      setError(`Couldn't sign out everywhere: ${err instanceof Error ? err.message : String(err)}`);
      setBusy(false);
    }
  }

  return (
    <div className="max-w-2xl space-y-6 text-sm">
      <section className="space-y-1">
        <h3 className="label-caps">This device</h3>
        <p>{session ? `Signed in until ${new Date(session.expiresAt).toLocaleString()}.` : 'Signed in with the server token.'}</p>
      </section>
      {remote && (
        <section className="space-y-1">
          <h3 className="label-caps">Addresses</h3>
          <ul className="space-y-0.5">
            {remote.publicUrls.map((u) => (
              <li key={u}>
                <code className="font-mono text-xs">{u}</code>
              </li>
            ))}
          </ul>
        </section>
      )}
      {remote && (
        <section className="space-y-1">
          <h3 className="label-caps">HTTPS</h3>
          <HttpsDetails remote={remote} />
        </section>
      )}
      {info?.session && (
        <section className="space-y-2">
          <h3 className="label-caps">Change password</h3>
          <ChangePassword />
        </section>
      )}
      <section className="space-y-2">
        <h3 className="label-caps">Signed-in devices</h3>
        <SignedInDevices />
      </section>
      <section className="space-y-2">
        <h3 className="label-caps">Sign out everywhere</h3>
        <p className="text-[var(--text-muted)]">Ends every session, this one included. Each device has to sign in again.</p>
        <button type="button" disabled={busy} onClick={() => void everywhere()} className="btn btn-danger px-3 py-1.5">
          Sign out everywhere
        </button>
        {error && (
          <p role="alert" className="text-[var(--danger)]">
            {error}
          </p>
        )}
      </section>
      {remote?.tls.mode === 'pinned' && <TurnOff />}
    </div>
  );
}
