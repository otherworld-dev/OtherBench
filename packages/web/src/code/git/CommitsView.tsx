import { useState, type JSX } from 'react';
import { useChanged } from '../../lib/useChanged.js';
import type { App } from '@otherbench/core/ports/store.js';
import type { GitCommit } from '@otherbench/core/types/code.js';
import { EditDiff } from '../../components/EditDiff.js';
import { diffTruncated, parseUnifiedDiff } from '../../lib/editDiff.js';
import { formatAge, formatRelativeTime } from '../../lib/relativeTime.js';
import { api } from '../../state/api.js';
import { CodeErrorLine } from '../CodeError.js';
import { useFetched } from './useFetched.js';

const PAGE = 50;
const EMPTY = 'text-sm text-[var(--text-faint)]';

/**
 * The Git tab's Commits view (spec 2026-12-08-git-tab-design): the current
 * branch's log, newest first, 50 at a time, with a mark on a commit that is
 * on no remote yet. A click shows the commit's diff.
 */
export function CommitsView({ app, tick, selected, onSelect }: { app: App; tick: number; selected: string | null; onSelect: (sha: string | null) => void }): JSX.Element {
  return selected === null ? <CommitList app={app} tick={tick} onOpen={onSelect} /> : <CommitDetail app={app} sha={selected} onBack={() => onSelect(null)} />;
}

function CommitList({ app, tick, onOpen }: { app: App; tick: number; onOpen: (sha: string) => void }): JSX.Element {
  const first = useFetched(`log:${app.id}`, () => api.apps.git.log(app.id, { limit: PAGE }), tick);
  // Older pages, added to on "Show more"; a refresh starts again from the first page.
  const [older, setOlder] = useState<{ commits: GitCommit[]; more: boolean } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<unknown>(null);
  if (useChanged([app.id, tick])) {
    setOlder(null);
    setMoreError(null);
  }

  if (first.data === null) return first.error !== null ? <CodeErrorLine error={first.error} fallback="Couldn't read the log." /> : <p className={EMPTY}>Loading…</p>;
  const commits = [...first.data.commits, ...(older?.commits ?? [])];
  const more = older ? older.more : first.data.more;

  async function showMore(): Promise<void> {
    if (loadingMore) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const next = await api.apps.git.log(app.id, { skip: commits.length, limit: PAGE });
      setOlder((o) => ({ commits: [...(o?.commits ?? []), ...next.commits], more: next.more }));
    } catch (err) {
      setMoreError(err);
    } finally {
      setLoadingMore(false);
    }
  }

  if (commits.length === 0) return <p className={EMPTY}>No commits yet</p>;
  return (
    <div className="space-y-2">
      {first.error !== null && <CodeErrorLine error={first.error} fallback="Couldn't refresh the log." />}
      <ul aria-label="Commits" className="space-y-0.5">
        {commits.map((c) => (
          <li key={c.sha} data-commit={c.short}>
            <button type="button" onClick={() => onOpen(c.sha)} className="block w-full rounded-sm px-1.5 py-1 text-left hover:bg-[var(--bg-sunken)]">
              <span className="block text-sm [overflow-wrap:anywhere]">{c.subject || '(no message)'}</span>
              <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-[var(--text-faint)]">
                <span className="font-mono">{c.short}</span>
                <span>{c.author}</span>
                <span title={formatRelativeTime(c.at * 1000)}>{formatAge(c.at * 1000)}</span>
                {c.unpushed && <span className="text-[var(--warn)]">not pushed</span>}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {moreError !== null && <CodeErrorLine error={moreError} fallback="Couldn't read more of the log." />}
      {more && (
        <button type="button" className="btn px-2 py-0.5 text-xs" disabled={loadingMore} onClick={() => void showMore()}>
          {loadingMore ? 'Loading…' : 'Show more'}
        </button>
      )}
    </div>
  );
}

function CommitDetail({ app, sha, onBack }: { app: App; sha: string; onBack: () => void }): JSX.Element {
  const shown = useFetched(`commit:${app.id}:${sha}`, () => api.apps.git.show(app.id, sha), 0);
  const back = (
    <button type="button" onClick={onBack} aria-label="Back to commits" className="text-xs text-[var(--text-muted)] hover:text-[var(--text)]">
      <span aria-hidden="true">← Commits</span>
    </button>
  );
  if (shown.data === null) {
    return (
      <div className="space-y-2">
        {back}
        {shown.error !== null ? <CodeErrorLine error={shown.error} fallback="Couldn't read the commit." /> : <p className={EMPTY}>Loading…</p>}
      </div>
    );
  }
  const { commit, diff } = shown.data;
  const files = parseUnifiedDiff(diff).filter((f) => f.lines.length > 0);
  return (
    <div data-testid="commit-detail" className="min-w-0 space-y-2">
      {back}
      <div>
        <h3 className="text-sm font-medium [overflow-wrap:anywhere]">{commit.subject || '(no message)'}</h3>
        <p className="text-xs text-[var(--text-muted)]">
          <span className="font-mono">{commit.short}</span>
          {` · ${commit.author} · ${formatRelativeTime(commit.at * 1000)}`}
        </p>
      </div>
      {files.length === 0 ? (
        <p className={EMPTY}>No text changes to show</p>
      ) : (
        files.map((f) => (
          <EditDiff key={f.path} info={{ path: f.path, lines: f.lines, added: f.lines.filter((l) => l.kind === 'add').length, removed: f.lines.filter((l) => l.kind === 'del').length, isNewFile: false }} />
        ))
      )}
      {diffTruncated(diff) && <p className="text-xs text-[var(--text-muted)]">The diff is too long, so only its start is shown.</p>}
    </div>
  );
}
