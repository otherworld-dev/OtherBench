import { useState, type JSX } from 'react';
import { remoteLabel } from '@otherbench/core/domain/app-remotes.js';
import type { App } from '@otherbench/core/ports/store.js';
import { api } from '../../state/api.js';
import { useOtherBenchStore } from '../../state/store.js';
import { CodeErrorLine } from '../CodeError.js';
import { useCodeRefresh } from '../useCodeRefresh.js';
import { RepoSetupCard } from './RepoSetupCard.js';
import { useFetched } from './useFetched.js';

/**
 * The app home's repo set-up (spec 2026-12-08-git-tab-design, Stage 1): the
 * same card as the Git tab's, so an app opened on a machine without its
 * folder offers "Clone here" on the first page seen. Nothing shows for an app
 * whose repo is already in order.
 */
export function AppRepoCard({ app }: { app: App }): JSX.Element | null {
  const [tick, setTick] = useState(0);
  useCodeRefresh(app.id, () => setTick((n) => n + 1));
  const repo = useFetched(`repo:${app.id}`, () => api.apps.repo.get(app.id), tick);
  if (repo.data === null) return null;
  return <RepoSetupCard app={app} repo={repo.data} onChanged={() => setTick((n) => n + 1)} />;
}

const LABEL = 'mb-1 block text-xs font-medium text-[var(--text-muted)]';
const HINT = 'mt-1 text-xs text-[var(--text-muted)]';

/**
 * The app form's remotes (spec 2026-12-08-git-tab-design): what is stored for
 * the app, read-only, with which one a clone starts from and a button to read
 * them again from this machine's folder. They are read from the folder, never
 * typed, so no URL with a credential in it can be entered here. Saves at
 * once, apart from the form's own Save.
 */
export function AppRemotesField({ appId }: { appId: string }): JSX.Element | null {
  const app = useOtherBenchStore((s) => s.apps.find((a) => a.id === appId) ?? null);
  const upsertApp = useOtherBenchStore((s) => s.upsertApp);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [note, setNote] = useState<string | null>(null);
  const repo = useFetched(app ? `repo:${app.id}` : null, () => api.apps.repo.get(appId), app?.updatedAt ?? 0);
  if (!app) return null;
  const remotes = repo.data?.remotes ?? [];
  const here = repo.data?.folder.state === 'repo';

  async function run(action: () => Promise<{ app: App; note: string }>): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const result = await action();
      upsertApp(result.app);
      setNote(result.note);
    } catch (err) {
      console.error(`[otherbench-web] changing the remotes of app ${appId} failed:`, err);
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-testid="app-remotes">
      <span className={LABEL}>Git remotes</span>
      {repo.data === null ? (
        repo.error !== null ? (
          <CodeErrorLine error={repo.error} fallback="Couldn't read this app's remotes." />
        ) : (
          <p className={HINT}>Loading…</p>
        )
      ) : remotes.length === 0 ? (
        <p className={HINT}>{here ? 'None stored yet.' : "None stored yet. They are read from the app's folder on a machine that has it."}</p>
      ) : (
        <ul className="space-y-0.5 text-xs">
          {remotes.map((r) => (
            <li key={r.name} className="flex items-baseline gap-2">
              <span className="shrink-0 font-mono">{r.name}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[var(--text-muted)]" title={r.url}>
                <bdi>{remoteLabel(r.url)}</bdi>
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {remotes.length > 1 && (
          <label className="flex items-center gap-1.5 text-xs">
            <span className="text-[var(--text-muted)]">Clone from</span>
            <select
              aria-label="Clone from"
              value={repo.data?.cloneRemote ?? ''}
              disabled={busy}
              onChange={(e) => void run(async () => ({ app: await api.apps.patch(appId, { cloneRemote: e.target.value }), note: `A clone now starts from ${e.target.value}.` }))}
              className="rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-0.5 text-sm text-[var(--text)]"
            >
              {remotes.map((r) => (
                <option key={r.name} value={r.name}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {here && (
          <button
            type="button"
            className="btn px-2 py-0.5 text-xs"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const r = await api.apps.repo.record(appId);
                return { app: r.app, note: r.skipped.length > 0 ? `Read from this folder. Left out: ${r.skipped.join(', ')} (not an address OtherBench stores).` : 'Read from this folder.' };
              })
            }
          >
            Re-read from this folder
          </button>
        )}
      </div>
      {note !== null && <p className={HINT}>{note}</p>}
      {error !== null && <CodeErrorLine error={error} fallback="That didn't work." />}
      <p className={HINT}>These follow the app to your other machines, so one that doesn&apos;t have its folder can clone it. No password or token is stored.</p>
    </div>
  );
}
