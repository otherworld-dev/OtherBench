import { useState, type JSX } from 'react';
import type { App } from '@otherbench/core/ports/store.js';
import type { MergeMethod, PullDetail, PullSummary } from '@otherbench/core/types/code.js';
import { MarkdownBody } from '../../components/MarkdownBody.js';
import { openInBrowser } from '../../desktop/bridge.js';
import { formatAge, formatRelativeTime } from '../../lib/relativeTime.js';
import { api } from '../../state/api.js';
import { CodeErrorLine, NO_GITHUB_REPO } from '../CodeError.js';
import { stayInApp } from '../stayInApp.js';
import { checksLabel } from './RepoStats.js';
import { startChatFromRef } from './startChatFromRef.js';
import { useFetched } from './useFetched.js';

const MUTED = 'text-xs text-[var(--text-muted)]';
const EMPTY = 'text-sm text-[var(--text-faint)]';

function age(iso: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? '' : formatAge(at);
}
function when(iso: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? '' : formatRelativeTime(at);
}

const REVIEW: Record<string, string> = { approved: 'approved', changes_requested: 'changes requested', review_required: 'review needed' };

/**
 * The Git tab's Pull requests view (spec 2026-12-08-git-tab-design): the
 * repo's open pull requests through the machine's own `gh`, and one pull
 * request with its comments, where it can be commented on, closed, reopened
 * or merged, or have a chat started on it. Every one of those is a button the
 * user clicks; merging asks first, and asks again when checks are failing.
 */
export function PullsView({ app, tick, selected, onSelect, onChanged }: { app: App; tick: number; selected: number | null; onSelect: (n: number | null) => void; onChanged: () => void }): JSX.Element {
  if (!app.githubRepo) return <p className="text-sm text-[var(--text-muted)]">{NO_GITHUB_REPO}</p>;
  return selected === null ? <PullList app={app} tick={tick} onOpen={onSelect} /> : <PullView app={app} number={selected} tick={tick} onBack={() => onSelect(null)} onChanged={onChanged} />;
}

function PullMeta({ pull }: { pull: PullSummary }): JSX.Element {
  const checks = checksLabel(pull.checks);
  return (
    <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-[var(--text-faint)]">
      <span className="font-mono">
        <bdi>{pull.branch}</bdi> → <bdi>{pull.base}</bdi>
      </span>
      {pull.draft && <span>draft</span>}
      {pull.checks !== 'none' && <span className={checks.className}>{`checks ${checks.text}`}</span>}
      {REVIEW[pull.review] && <span>{REVIEW[pull.review]}</span>}
      <span>{age(pull.updatedAt)}</span>
    </span>
  );
}

function PullList({ app, tick, onOpen }: { app: App; tick: number; onOpen: (n: number) => void }): JSX.Element {
  const [state, setState] = useState<'open' | 'closed'>('open');
  const list = useFetched(`prs:${app.id}:${state}`, () => api.apps.prs.list(app.id, state), tick);
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <p className={`min-w-0 flex-1 truncate ${MUTED}`}>{list.data ? `${list.data.repo} · ${list.data.pulls.length} ${state}` : (app.githubRepo ?? '')}</p>
        <div role="group" aria-label="Pull request state" className="flex shrink-0 rounded border border-[var(--border)] text-xs">
          {(['open', 'closed'] as const).map((s) => (
            <button key={s} type="button" aria-pressed={state === s} onClick={() => setState(s)} className={`px-2 py-0.5 ${state === s ? 'bg-[var(--bg-sunken)] text-[var(--text)]' : 'text-[var(--text-muted)] hover:text-[var(--text)]'}`}>
              {s === 'open' ? 'Open' : 'Closed'}
            </button>
          ))}
        </div>
      </div>
      {list.error !== null && <CodeErrorLine error={list.error} fallback="Couldn't load the pull requests." />}
      {list.data === null ? (
        list.error === null && <p className={EMPTY}>Loading…</p>
      ) : list.data.pulls.length === 0 ? (
        <p className={EMPTY}>{state === 'open' ? 'No open pull requests' : 'No closed pull requests'}</p>
      ) : (
        <ul aria-label="Pull requests" className="space-y-0.5">
          {list.data.pulls.map((p) => (
            <li key={p.number} data-pull={p.number}>
              <button type="button" data-testid={`pull-row-${p.number}`} onClick={() => onOpen(p.number)} className="flex w-full items-start gap-2 rounded-sm px-1.5 py-1 text-left text-sm hover:bg-[var(--bg-sunken)]">
                <span className="shrink-0 tabular-nums text-[var(--text-faint)]">#{p.number}</span>
                <span className="min-w-0 flex-1">
                  <span className="block [overflow-wrap:anywhere]">{p.title}</span>
                  <PullMeta pull={p} />
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const METHODS: { id: MergeMethod; label: string }[] = [
  { id: 'merge', label: 'Merge commit' },
  { id: 'squash', label: 'Squash' },
  { id: 'rebase', label: 'Rebase' },
];

function PullView({ app, number, tick, onBack, onChanged }: { app: App; number: number; tick: number; onBack: () => void; onChanged: () => void }): JSX.Element {
  const [reload, setReload] = useState(0);
  const loaded = useFetched(`pr:${app.id}:${number}`, () => api.apps.prs.get(app.id, number), tick + reload);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ error: unknown; fallback: string } | null>(null);
  const [merging, setMerging] = useState(false);
  const [method, setMethod] = useState<MergeMethod>('merge');
  const [anyway, setAnyway] = useState(false);

  async function act(what: string, fallback: string, run: () => Promise<void>): Promise<boolean> {
    if (busy !== null) return false;
    setBusy(what);
    setError(null);
    try {
      await run();
      setReload((n) => n + 1);
      onChanged();
      return true;
    } catch (err) {
      console.error(`[otherbench-web] pull request #${number} ${what} failed:`, err);
      setError({ error: err, fallback });
      return false;
    } finally {
      setBusy(null);
    }
  }

  const back = (
    <button type="button" onClick={onBack} aria-label="Back to pull requests" className="text-xs text-[var(--text-muted)] hover:text-[var(--text)]">
      <span aria-hidden="true">← Pull requests</span>
    </button>
  );
  const pull: PullDetail | null = loaded.data;
  if (pull === null) {
    return (
      <div className="space-y-2">
        {back}
        {loaded.error !== null ? <CodeErrorLine error={loaded.error} fallback="Couldn't load the pull request." /> : <p className={EMPTY}>Loading…</p>}
      </div>
    );
  }

  const open = pull.state === 'open';
  const failing = pull.checks === 'failing';
  const conflicting = pull.mergeable === 'conflicting';
  async function startChat(): Promise<void> {
    if (pull === null || busy !== null) return;
    setBusy('chat');
    setError(null);
    try {
      await startChatFromRef(app, { label: `#${pull.number}`, title: pull.title, url: pull.url, body: pull.body, branch: pull.branch });
      onBack();
    } catch (err) {
      console.error(`[otherbench-web] failed to start a chat on pull request #${number}:`, err);
      setError({ error: err, fallback: "Couldn't start the chat." });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div data-testid="pull-detail" className="min-w-0 space-y-3">
      <div className="flex items-center gap-2">
        {back}
        <span className="flex-1" />
        <a
          href={pull.url}
          onClick={(e) => {
            e.preventDefault();
            void openInBrowser(pull.url);
          }}
          className="text-xs text-[var(--accent)] hover:underline"
        >
          Open on GitHub
        </a>
      </div>
      <div>
        <h3 className="text-sm font-medium [overflow-wrap:anywhere]">{`#${pull.number} ${pull.title}`}</h3>
        <p className={MUTED}>
          <span data-testid="pull-state">{pull.state === 'merged' ? 'Merged' : open ? (pull.draft ? 'Draft' : 'Open') : 'Closed'}</span>
          {` · ${pull.author}`}
          {when(pull.createdAt) && ` · ${when(pull.createdAt)}`}
        </p>
        <PullMeta pull={pull} />
        {conflicting && open && <p className="mt-0.5 text-xs text-[var(--danger)]">This branch has conflicts with the base branch.</p>}
      </div>
      <div onClick={stayInApp} className="min-w-0 [overflow-wrap:anywhere]">
        {pull.body.trim() ? <MarkdownBody text={pull.body} /> : <p className={EMPTY}>No description provided.</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy !== null} onClick={() => void startChat()} className="btn btn-primary px-2.5 py-1">
          Start a chat on this
        </button>
        {open && (
          <button type="button" disabled={busy !== null} aria-expanded={merging} onClick={() => setMerging((m) => !m)} className="btn px-2.5 py-1">
            Merge…
          </button>
        )}
        {pull.state !== 'merged' && (
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void act('state', "Couldn't change the pull request.", () => (open ? api.apps.prs.close(app.id, number) : api.apps.prs.reopen(app.id, number)))}
            className="btn px-2.5 py-1"
          >
            {open ? 'Close' : 'Reopen'}
          </button>
        )}
      </div>
      {merging && open && (
        <div role="group" aria-label="Merge this pull request" data-testid="merge-confirm" className="space-y-2 rounded border border-[var(--border)] bg-[var(--bg)] p-2 text-sm">
          <p>
            Merge <span className="font-mono">{pull.branch}</span> into <span className="font-mono">{pull.base}</span> on GitHub?
          </p>
          <label className="flex items-center gap-2 text-xs">
            <span className="text-[var(--text-muted)]">How</span>
            <select aria-label="How to merge" value={method} onChange={(e) => setMethod(e.target.value as MergeMethod)} className="rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-0.5 text-sm">
              {METHODS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
          {failing && (
            <label className="flex items-start gap-2 text-xs text-[var(--danger)]">
              <input type="checkbox" checked={anyway} onChange={(e) => setAnyway(e.target.checked)} className="mt-0.5" />
              <span>Its checks are failing. Merge anyway.</span>
            </label>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              className="btn btn-primary px-2.5 py-1"
              disabled={busy !== null || (failing && !anyway)}
              onClick={() =>
                void act('merge', "Couldn't merge the pull request.", () => api.apps.prs.merge(app.id, number, method)).then((ok) => {
                  if (ok) setMerging(false);
                })
              }
            >
              {busy === 'merge' ? 'Merging…' : `Merge into ${pull.base}`}
            </button>
            <button type="button" className="btn px-2.5 py-1" disabled={busy !== null} onClick={() => setMerging(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {error !== null && <CodeErrorLine error={error.error} fallback={error.fallback} />}
      <section aria-label="Comments" className="space-y-2 border-t border-[var(--border)] pt-2">
        <h4 className="label-caps text-[var(--text-muted)]">{pull.commentList.length === 1 ? '1 comment' : `${pull.commentList.length} comments`}</h4>
        {pull.commentList.length > 0 && (
          <ul className="space-y-2">
            {pull.commentList.map((c, i) => (
              <li key={i} className="rounded-sm border border-[var(--border)] p-2">
                <p className={`mb-1 ${MUTED}`}>
                  {c.author}
                  {when(c.createdAt) && ` · ${when(c.createdAt)}`}
                </p>
                <div onClick={stayInApp} className="min-w-0 [overflow-wrap:anywhere]">
                  <MarkdownBody text={c.body} />
                </div>
              </li>
            ))}
          </ul>
        )}
        <textarea
          aria-label="Comment"
          placeholder="Leave a comment…"
          value={comment}
          readOnly={busy === 'comment'}
          rows={3}
          onChange={(e) => setComment(e.target.value)}
          className="w-full resize-y rounded border border-[var(--border-strong)] bg-[var(--bg)] px-2 py-1.5 text-sm read-only:opacity-60 focus:border-[var(--accent)] focus:outline-none"
        />
        <button
          type="button"
          disabled={busy !== null || comment.trim() === ''}
          onClick={() =>
            void act('comment', "Couldn't post the comment.", () => api.apps.prs.comment(app.id, number, comment.trim())).then((ok) => {
              if (ok) setComment('');
            })
          }
          className="btn px-2.5 py-1"
        >
          Comment
        </button>
      </section>
    </div>
  );
}
