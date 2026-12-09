import { useState, type JSX } from 'react';
import type { App } from '@otherbench/core/ports/store.js';
import type { GitBranchInfo } from '@otherbench/core/types/code.js';
import { formatAge } from '../../lib/relativeTime.js';
import { api } from '../../state/api.js';
import { CodeErrorLine } from '../CodeError.js';
import { useFetched } from './useFetched.js';

const EMPTY = 'text-sm text-[var(--text-faint)]';

/** How a branch stands against the default one, in a few words. */
export function branchStanding(b: GitBranchInfo, base: string | null): string {
  if (base === null || b.ahead === null || b.behind === null) return '';
  if (b.name === base) return 'the default branch';
  if (b.merged) return `merged into ${base}`;
  const parts: string[] = [];
  if (b.ahead > 0) parts.push(`${b.ahead} ahead`);
  if (b.behind > 0) parts.push(`${b.behind} behind`);
  return parts.length === 0 ? `level with ${base}` : `${parts.join(', ')} of ${base}`;
}

/**
 * The Git tab's Branches view: every local branch, newest commit first, with
 * how it stands against the default branch. A branch can be switched to, and
 * one that isn't checked out can be deleted after a confirm. Deleting is git's
 * own safe delete, so a branch whose commits aren't merged is refused and
 * git's reason is shown; nothing on a remote is touched. With `readOnly` (the
 * focused chat runs on another machine) the list still shows and both actions
 * are off.
 */
export function BranchesView({ app, tick, readOnly, onChanged }: { app: App; tick: number; readOnly: boolean; onChanged: () => void }): JSX.Element {
  const [reload, setReload] = useState(0);
  const list = useFetched(`branches:${app.id}`, () => api.apps.git.branchList(app.id), tick + reload);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  if (list.data === null) return list.error !== null ? <CodeErrorLine error={list.error} fallback="Couldn't list the branches." /> : <p className={EMPTY}>Loading…</p>;
  const { base, branches, truncated } = list.data;
  if (branches.length === 0) return <p className={EMPTY}>No branches yet</p>;

  async function act(name: string, action: () => Promise<void>): Promise<void> {
    if (busy !== null || readOnly) return;
    setBusy(name);
    setError(null);
    try {
      await action();
    } catch (err) {
      console.error(`[otherbench-web] branch action on ${name} failed:`, err);
      setError(err);
    } finally {
      setBusy(null);
      setConfirming(null);
      setReload((n) => n + 1);
      // The branch, the changed files and the counts all follow from which branch is checked out.
      onChanged();
    }
  }

  return (
    <div className="space-y-2">
      {base !== null && <p className="text-xs text-[var(--text-muted)]">{`Compared with ${base}.`}</p>}
      {error !== null && <CodeErrorLine error={error} fallback="That didn't work." testId="branch-error" />}
      <ul aria-label="Branches" className="space-y-1">
        {branches.map((b) => {
          const standing = branchStanding(b, base);
          return (
            <li key={b.name} data-branch={b.name} className="rounded-sm px-1.5 py-1 hover:bg-[var(--bg-sunken)]">
              <div className="flex items-baseline gap-2">
                <span className={`min-w-0 flex-1 font-mono text-xs [overflow-wrap:anywhere] ${b.current ? 'font-semibold' : ''}`}>
                  <bdi>{b.name}</bdi>
                </span>
                {b.current ? (
                  <span className="shrink-0 text-xs text-[var(--accent)]">current</span>
                ) : (
                  <>
                    <button type="button" className="btn shrink-0 px-1.5 py-0 text-xs" disabled={readOnly || busy !== null} aria-label={`Switch to ${b.name}`} onClick={() => void act(b.name, () => api.apps.git.checkout(app.id, b.name))}>
                      Switch
                    </button>
                    <button
                      type="button"
                      className="btn shrink-0 px-1.5 py-0 text-xs"
                      disabled={readOnly || busy !== null}
                      aria-label={`Delete ${b.name}`}
                      aria-expanded={confirming === b.name}
                      onClick={() => setConfirming((c) => (c === b.name ? null : b.name))}
                    >
                      Delete…
                    </button>
                  </>
                )}
              </div>
              <p className="mt-0.5 text-xs text-[var(--text-faint)] [overflow-wrap:anywhere]">
                <span className="font-mono">{b.short}</span>
                {` ${b.subject}`}
              </p>
              <p className="flex flex-wrap gap-x-2 text-xs text-[var(--text-faint)]">
                {standing !== '' && <span className={b.merged && b.name !== base ? 'text-[var(--success)]' : ''}>{standing}</span>}
                {b.upstream === null ? <span>not on a remote</span> : <span className="font-mono">{b.upstream}</span>}
                <span>{formatAge(b.at * 1000)}</span>
              </p>
              {confirming === b.name && (
                <div role="group" aria-label={`Delete ${b.name}`} data-testid="branch-delete-confirm" className="mt-1.5 space-y-1.5 rounded border border-[var(--border)] bg-[var(--bg)] p-2 text-sm">
                  <p>
                    Delete the branch <span className="font-mono">{b.name}</span> from this folder?
                  </p>
                  <p className="text-xs text-[var(--text-muted)]">
                    {b.merged === false ? 'It has commits that are not merged, so git will refuse unless they are on its remote. ' : ''}
                    Nothing on a remote is deleted.
                  </p>
                  <div className="flex gap-2">
                    <button type="button" className="btn btn-danger px-2.5 py-0.5 text-xs" disabled={busy !== null} onClick={() => void act(b.name, () => api.apps.git.branchDelete(app.id, b.name))}>
                      {busy === b.name ? 'Deleting…' : 'Delete branch'}
                    </button>
                    <button type="button" className="btn px-2.5 py-0.5 text-xs" onClick={() => setConfirming(null)}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {truncated && <p className="text-xs text-[var(--text-muted)]">{`Only the ${branches.length} branches with the newest commits are listed.`}</p>}
      {readOnly && <p className="text-xs text-[var(--text-muted)]">This chat runs on another machine, so switching and deleting branches are off here.</p>}
    </div>
  );
}
