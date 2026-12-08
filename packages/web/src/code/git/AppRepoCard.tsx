import { useState, type JSX } from 'react';
import { APP_REMOTES_MAX, isRemoteName, isRemoteUrl } from '@otherbench/core/domain/app-remotes.js';
import type { App } from '@otherbench/core/ports/store.js';
import type { AppRemote } from '@otherbench/core/types/code.js';
import { api } from '../../state/api.js';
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

const LABEL = 'label-caps mb-1 block text-[var(--text-muted)]';
const HINT = 'mt-1 text-xs text-[var(--text-muted)]';
const INPUT = 'rounded-sm border border-[var(--border-strong)] bg-[var(--bg)] px-2 py-1.5 font-mono text-xs';

/** Why the remotes as typed can't be saved, or null. Rows left wholly blank are ignored, as the form drops them. */
export function remotesProblem(rows: readonly AppRemote[]): string | null {
  const kept = typedRemotes(rows);
  if (kept.length > APP_REMOTES_MAX) return `An app can have at most ${APP_REMOTES_MAX} git remotes.`;
  const seen = new Set<string>();
  for (const r of kept) {
    if (r.name === '') return 'Give each git remote a name, such as origin.';
    if (!isRemoteName(r.name)) return `"${r.name}" can't be a git remote's name: use letters, digits, ".", "_" and "-".`;
    if (seen.has(r.name)) return `There are two git remotes called "${r.name}".`;
    seen.add(r.name);
    if (r.url === '') return `Give the git remote "${r.name}" its address.`;
    if (!isRemoteUrl(r.url)) return `The address of "${r.name}" must be https://host/path, ssh://host/path or user@host:path, with no password or token in it.`;
  }
  return null;
}

/** The rows as they are saved: trimmed, and any row left wholly blank dropped. */
export function typedRemotes(rows: readonly AppRemote[]): AppRemote[] {
  return rows.map((r) => ({ name: r.name.trim(), url: r.url.trim() })).filter((r) => r.name !== '' || r.url !== '');
}

export interface AppRemotesFieldProps {
  remotes: AppRemote[];
  /** The remote a clone starts from, by name; '' for origin, else the first. */
  cloneRemote: string;
  onChange: (remotes: AppRemote[]) => void;
  onCloneRemote: (name: string) => void;
  /** Reads the remotes of the app's folder on this machine; left out where there is no folder to read (a new app fills them from the folder it picks). */
  onRead?: () => Promise<AppRemote[]>;
}

/**
 * The app form's git remotes (spec 2026-12-08-git-tab-design): typed by hand, a
 * name and an address each, and saved with the rest of the form. They follow
 * the app to other machines, where one that doesn't have its folder clones
 * from the first and adds the rest; on a machine that has the folder, the Git
 * tab offers to set the folder's remotes to match. "Read from this folder"
 * fills them from the folder's own git config instead. An address with a
 * password or token in it is refused, since nothing of the kind is stored.
 */
export function AppRemotesField({ remotes, cloneRemote, onChange, onCloneRemote, onRead }: AppRemotesFieldProps): JSX.Element {
  const [reading, setReading] = useState(false);
  const [readError, setReadError] = useState<unknown>(null);
  const named = typedRemotes(remotes).filter((r) => r.name !== '');
  const setRow = (index: number, patch: Partial<AppRemote>): void => onChange(remotes.map((r, i) => (i === index ? { ...r, ...patch } : r)));

  async function read(): Promise<void> {
    if (!onRead || reading) return;
    setReading(true);
    setReadError(null);
    try {
      onChange(await onRead());
    } catch (err) {
      console.error('[otherbench-web] reading the folder\'s git remotes failed:', err);
      setReadError(err);
    } finally {
      setReading(false);
    }
  }

  return (
    <div data-testid="app-remotes" role="group" aria-label="Git remotes">
      <span className={LABEL}>Git remotes</span>
      {remotes.length === 0 && <p className="text-xs text-[var(--text-muted)]">None set.</p>}
      <ul className="space-y-1.5">
        {remotes.map((r, i) => (
          <li key={i} className="flex items-center gap-2">
            <input
              aria-label={`Remote ${i + 1} name`}
              value={r.name}
              placeholder="origin"
              onChange={(e) => setRow(i, { name: e.target.value })}
              className={`${INPUT} w-24 shrink-0`}
            />
            <input
              aria-label={`Remote ${i + 1} address`}
              value={r.url}
              placeholder="https://host/owner/name.git or git@host:owner/name.git"
              onChange={(e) => setRow(i, { url: e.target.value })}
              className={`${INPUT} min-w-0 flex-1`}
            />
            <button type="button" aria-label={`Remove remote ${r.name.trim() || i + 1}`} onClick={() => onChange(remotes.filter((_, j) => j !== i))} className="btn shrink-0 px-2 py-1 text-xs">
              Remove
            </button>
          </li>
        ))}
      </ul>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" className="btn px-2 py-0.5 text-xs" disabled={remotes.length >= APP_REMOTES_MAX} onClick={() => onChange([...remotes, { name: remotes.length === 0 ? 'origin' : '', url: '' }])}>
          Add remote
        </button>
        {onRead && (
          <button type="button" className="btn px-2 py-0.5 text-xs" disabled={reading} onClick={() => void read()}>
            {reading ? 'Reading…' : 'Read from this folder'}
          </button>
        )}
        {named.length > 1 && (
          <label className="flex items-center gap-1.5 text-xs">
            <span className="text-[var(--text-muted)]">Clone from</span>
            <select
              aria-label="Clone from"
              value={named.some((r) => r.name === cloneRemote) ? cloneRemote : (named.find((r) => r.name === 'origin') ?? named[0])?.name}
              onChange={(e) => onCloneRemote(e.target.value)}
              className="rounded-sm border border-[var(--border-strong)] bg-[var(--bg)] px-1.5 py-0.5 text-sm text-[var(--text)]"
            >
              {named.map((r) => (
                <option key={r.name} value={r.name}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {readError !== null && <CodeErrorLine error={readError} fallback="Couldn't read this folder's remotes." />}
      <p className={HINT}>
        These follow the app to your other machines: one without its folder clones from here, and the Git tab offers to set a folder&apos;s remotes to match. No password or token is stored, so leave them out of the address.
      </p>
    </div>
  );
}
