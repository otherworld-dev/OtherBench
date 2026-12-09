import type { JSX } from 'react';
import type { App } from '@otherbench/core/ports/store.js';
import type { ReleaseSummary } from '@otherbench/core/types/code.js';
import { MarkdownBody } from '../../components/MarkdownBody.js';
import { openInBrowser } from '../../desktop/bridge.js';
import { formatAge, formatRelativeTime } from '../../lib/relativeTime.js';
import { api } from '../../state/api.js';
import { CodeErrorLine, NO_GITHUB_REPO } from '../CodeError.js';
import { stayInApp } from '../stayInApp.js';
import { useFetched } from './useFetched.js';

const MUTED = 'text-xs text-[var(--text-muted)]';
const EMPTY = 'text-sm text-[var(--text-faint)]';

/** A file's size in the nearest sensible unit. */
export function fileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** What kind of release it is, in the words GitHub uses; '' for an ordinary one. */
function kinds(r: ReleaseSummary): string[] {
  return [...(r.latest ? ['latest'] : []), ...(r.prerelease ? ['pre-release'] : []), ...(r.draft ? ['draft'] : [])];
}

/**
 * The Git tab's Releases view: the repo's releases through the machine's own
 * `gh`, newest first, and one release with its notes, its files and how many
 * commits this machine's branch has made since its tag. Read-only: nothing
 * here publishes, edits or deletes a release.
 */
export function ReleasesView({ app, tick, selected, onSelect }: { app: App; tick: number; selected: string | null; onSelect: (tag: string | null) => void }): JSX.Element {
  if (!app.githubRepo) return <p className="text-sm text-[var(--text-muted)]">{NO_GITHUB_REPO}</p>;
  return selected === null ? <ReleaseList app={app} tick={tick} onOpen={onSelect} /> : <ReleaseView app={app} tag={selected} tick={tick} onBack={() => onSelect(null)} />;
}

function ReleaseList({ app, tick, onOpen }: { app: App; tick: number; onOpen: (tag: string) => void }): JSX.Element {
  const list = useFetched(`releases:${app.id}`, () => api.apps.releases.list(app.id), tick);
  if (list.data === null) return list.error !== null ? <CodeErrorLine error={list.error} fallback="Couldn't load the releases." /> : <p className={EMPTY}>Loading…</p>;
  if (list.data.releases.length === 0) return <p className={EMPTY}>No releases yet</p>;
  return (
    <ul aria-label="Releases" className="space-y-0.5">
      {list.data.releases.map((r) => {
        const at = Date.parse(r.publishedAt);
        return (
          <li key={r.tag} data-release={r.tag}>
            <button type="button" onClick={() => onOpen(r.tag)} className="block w-full rounded-sm px-1.5 py-1 text-left hover:bg-[var(--bg-sunken)]">
              <span className="block text-sm [overflow-wrap:anywhere]">{r.name || r.tag}</span>
              <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-[var(--text-faint)]">
                <span className="font-mono">{r.tag}</span>
                {kinds(r).map((k) => (
                  <span key={k} className={k === 'latest' ? 'text-[var(--success)]' : ''}>
                    {k}
                  </span>
                ))}
                {!Number.isNaN(at) && <span>{formatAge(at)}</span>}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function ReleaseView({ app, tag, tick, onBack }: { app: App; tag: string; tick: number; onBack: () => void }): JSX.Element {
  const loaded = useFetched(`release:${app.id}:${tag}`, () => api.apps.releases.get(app.id, tag), tick);
  const back = (
    <button type="button" onClick={onBack} aria-label="Back to releases" className="text-xs text-[var(--text-muted)] hover:text-[var(--text)]">
      <span aria-hidden="true">← Releases</span>
    </button>
  );
  const r = loaded.data;
  if (r === null) {
    return (
      <div className="space-y-2">
        {back}
        {loaded.error !== null ? <CodeErrorLine error={loaded.error} fallback="Couldn't load the release." /> : <p className={EMPTY}>Loading…</p>}
      </div>
    );
  }
  const at = Date.parse(r.publishedAt);
  return (
    <div data-testid="release-detail" className="min-w-0 space-y-3">
      <div className="flex items-center gap-2">
        {back}
        <span className="flex-1" />
        {r.url !== '' && (
          <a
            href={r.url}
            onClick={(e) => {
              e.preventDefault();
              void openInBrowser(r.url);
            }}
            className="text-xs text-[var(--accent)] hover:underline"
          >
            Open on GitHub
          </a>
        )}
      </div>
      <div>
        <h3 className="text-sm font-medium [overflow-wrap:anywhere]">{r.name || r.tag}</h3>
        <p className={MUTED}>
          <span className="font-mono">{r.tag}</span>
          {kinds(r).map((k) => ` · ${k}`)}
          {!Number.isNaN(at) && ` · ${formatRelativeTime(at)}`}
        </p>
        {r.commitsSince !== null && (
          <p data-testid="release-commits-since" className={MUTED}>
            {r.commitsSince === 0 ? 'This branch has no commits since it.' : `This branch has ${r.commitsSince} ${r.commitsSince === 1 ? 'commit' : 'commits'} since it.`}
          </p>
        )}
      </div>
      <div onClick={stayInApp} className="min-w-0 [overflow-wrap:anywhere]">
        {r.body.trim() ? <MarkdownBody text={r.body} /> : <p className={EMPTY}>No release notes.</p>}
      </div>
      <section aria-label="Files" className="space-y-1 border-t border-[var(--border)] pt-2">
        <h4 className="label-caps text-[var(--text-muted)]">{r.assets.length === 1 ? '1 file' : `${r.assets.length} files`}</h4>
        <ul className="space-y-0.5">
          {r.assets.map((a) => (
            <li key={a.name} className="flex items-baseline gap-2 text-xs">
              <button type="button" aria-label={`Open ${a.name} on GitHub`} disabled={a.url === ''} onClick={() => void openInBrowser(a.url)} className="min-w-0 flex-1 text-left font-mono text-[var(--accent)] [overflow-wrap:anywhere] hover:underline disabled:text-[var(--text)]">
                {a.name}
              </button>
              <span className="shrink-0 tabular-nums text-[var(--text-faint)]">{fileSize(a.size)}</span>
              <span className="shrink-0 tabular-nums text-[var(--text-faint)]">{`${a.downloads.toLocaleString()} ${a.downloads === 1 ? 'download' : 'downloads'}`}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
