import type { JSX } from 'react';
import { remoteLabel } from '@otherbench/core/domain/app-remotes.js';
import type { App } from '@otherbench/core/ports/store.js';
import type { AppRemote, GitRemoteState, GitRemotesView } from '@otherbench/core/types/code.js';
import { formatRelativeTime } from '../../lib/relativeTime.js';

/** Where the branch stands against a remote, in a few words. */
export function remoteStanding(r: GitRemoteState): { text: string; tone: 'ok' | 'warn' | 'muted' } {
  if (!r.tracked) return r.ahead > 0 ? { text: `${r.ahead} to push`, tone: 'warn' } : { text: 'branch not there', tone: 'muted' };
  if (r.ahead === 0 && r.behind === 0) return { text: 'in step', tone: 'ok' };
  const parts: string[] = [];
  if (r.ahead > 0) parts.push(`${r.ahead} to push`);
  if (r.behind > 0) parts.push(`${r.behind} to pull`);
  return { text: parts.join(', '), tone: 'warn' };
}

const TONE = { ok: 'text-[var(--success)]', warn: 'text-[var(--warn)]', muted: 'text-[var(--text-faint)]' } as const;

/**
 * The top of the Git tab (spec 2026-12-08-git-tab-design): the app, its
 * branch, and one line per remote with where the branch stands there. With the
 * folder on this machine the lines come from git (`view`), as fresh as the
 * last fetch, whose time is shown; without it they are the app's stored
 * remotes, with nothing to compare.
 */
export function RepoHeader({ app, view, stored }: { app: App; view: GitRemotesView | null; stored: AppRemote[] }): JSX.Element {
  const lines: { name: string; url: string; state: GitRemoteState | null }[] = view ? view.remotes.map((r) => ({ name: r.name, url: r.url, state: r })) : stored.map((r) => ({ name: r.name, url: r.url, state: null }));
  return (
    <div data-testid="git-header" className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="min-w-0 truncate text-sm font-semibold" title={app.name}>
          {app.name}
        </h3>
        {view && (
          <span data-testid="git-header-branch" className="shrink-0 rounded-sm border border-[var(--border)] px-1.5 font-mono text-[0.7rem] text-[var(--text-muted)]">
            <bdi>{view.branch ?? 'detached'}</bdi>
          </span>
        )}
      </div>
      {lines.length === 0 ? (
        <p className="text-xs text-[var(--text-faint)]">{view ? 'This repository has no remotes.' : 'No git remote is stored for this app yet.'}</p>
      ) : (
        <ul aria-label="Remotes" className="space-y-0.5 text-xs">
          {lines.map((l) => {
            const standing = l.state ? remoteStanding(l.state) : null;
            return (
              <li key={l.name} data-remote={l.name} className="flex items-baseline gap-2">
                <span className="shrink-0 font-mono">{l.name}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-[var(--text-muted)]" title={l.url}>
                  <bdi>{remoteLabel(l.url)}</bdi>
                </span>
                {standing && <span className={`shrink-0 ${TONE[standing.tone]}`}>{standing.text}</span>}
              </li>
            );
          })}
        </ul>
      )}
      {view && lines.length > 0 && (
        <p data-testid="git-last-fetched" className="text-[0.7rem] text-[var(--text-faint)]">
          {view.lastFetchedAt === null ? 'Never fetched, so these counts only know what this folder has seen.' : `As of the last fetch, ${formatRelativeTime(view.lastFetchedAt)}.`}
        </p>
      )}
    </div>
  );
}
