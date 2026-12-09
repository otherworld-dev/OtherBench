import { useEffect, useRef, useState, type JSX } from 'react';
import type { App } from '@otherbench/core/ports/store.js';
import type { WorkflowJob, WorkflowRun } from '@otherbench/core/types/code.js';
import { openInBrowser } from '../../desktop/bridge.js';
import { formatAge, formatRelativeTime } from '../../lib/relativeTime.js';
import { api } from '../../state/api.js';
import { CodeErrorLine, NO_GITHUB_REPO } from '../CodeError.js';
import { useFetched } from './useFetched.js';

const MUTED = 'text-xs text-[var(--text-muted)]';
const EMPTY = 'text-sm text-[var(--text-faint)]';
/** How often the view asks again while a run is still going. Nothing is asked once every run has finished. */
const POLL_MS = 20_000;
/** How many more times a run is asked for after a re-run, even while GitHub still calls it completed. */
const RERUN_NUDGES = 3;

type RunState = 'passing' | 'failing' | 'running' | 'cancelled' | 'skipped';

/** GitHub's status and conclusion as one word for a run or a job. */
export function runState(r: Pick<WorkflowRun, 'status' | 'conclusion'>): RunState {
  if (r.status !== 'completed') return 'running';
  if (r.conclusion === 'success') return 'passing';
  if (r.conclusion === 'cancelled') return 'cancelled';
  if (r.conclusion === 'skipped' || r.conclusion === 'neutral') return 'skipped';
  return 'failing';
}

const STATE: Record<RunState, { text: string; className: string }> = {
  passing: { text: 'passed', className: 'text-[var(--success)]' },
  failing: { text: 'failed', className: 'text-[var(--danger)]' },
  running: { text: 'running', className: 'text-[var(--warn)]' },
  cancelled: { text: 'cancelled', className: 'text-[var(--text-faint)]' },
  skipped: { text: 'skipped', className: 'text-[var(--text-faint)]' },
};

function age(iso: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? '' : formatAge(at);
}

/** How long a job took, as "2m 5s"; '' while it hasn't finished or the times can't be read. */
export function jobDuration(j: Pick<WorkflowJob, 'startedAt' | 'completedAt'>): string {
  const from = Date.parse(j.startedAt);
  const to = Date.parse(j.completedAt);
  if (Number.isNaN(from) || Number.isNaN(to) || to < from) return '';
  const s = Math.round((to - from) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/**
 * The Git tab's Checks view: the repo's GitHub Actions runs through the
 * machine's own `gh`, for the folder's current branch or every branch, and
 * one run with its jobs, each with a link to its log. A run can be run again,
 * whole or only its failed jobs; that is a button the user clicks. While a run
 * is still going the view asks again every 20 seconds, and stops once all
 * have finished.
 */
export function ChecksView({
  app,
  tick,
  branch,
  selected,
  onSelect,
}: {
  app: App;
  tick: number;
  /** The folder's current branch on this machine; null when it isn't here or is detached. */
  branch: string | null;
  selected: number | null;
  onSelect: (run: number | null) => void;
}): JSX.Element {
  if (!app.githubRepo) return <p className="text-sm text-[var(--text-muted)]">{NO_GITHUB_REPO}</p>;
  return selected === null ? <RunList app={app} tick={tick} branch={branch} onOpen={onSelect} /> : <RunView app={app} run={selected} tick={tick} onBack={() => onSelect(null)} />;
}

/** Calls `again` every POLL_MS while `on`, so a list or a run is fetched again until nothing is running. */
function usePoll(on: boolean, again: () => void): void {
  const latest = useRef(again);
  useEffect(() => {
    latest.current = again;
  });
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => latest.current(), POLL_MS);
    return () => clearInterval(timer);
  }, [on]);
}

function RunList({ app, tick, branch, onOpen }: { app: App; tick: number; branch: string | null; onOpen: (run: number) => void }): JSX.Element {
  // This branch by default; all branches where there is no branch to narrow to.
  const [all, setAll] = useState(false);
  const scope = all || branch === null ? null : branch;
  const [poll, setPoll] = useState(0);
  const list = useFetched(`runs:${app.id}:${scope ?? '*'}`, () => api.apps.runs.list(app.id, scope ?? undefined), tick + poll);
  // Not while the last ask failed: a list that can't be read would otherwise be asked for every 20 seconds for good.
  usePoll(list.error === null && (list.data?.runs.some((r) => runState(r) === 'running') ?? false), () => setPoll((n) => n + 1));

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <p className={`min-w-0 flex-1 truncate ${MUTED}`}>{list.data ? `${list.data.repo} · ${scope ?? 'all branches'}` : (app.githubRepo ?? '')}</p>
        {branch !== null && (
          <div role="group" aria-label="Which branches" className="flex shrink-0 rounded border border-[var(--border)] text-xs">
            {[false, true].map((a) => (
              <button key={String(a)} type="button" aria-pressed={all === a} onClick={() => setAll(a)} className={`px-2 py-0.5 ${all === a ? 'bg-[var(--bg-sunken)] text-[var(--text)]' : 'text-[var(--text-muted)] hover:text-[var(--text)]'}`}>
                {a ? 'All' : 'This branch'}
              </button>
            ))}
          </div>
        )}
      </div>
      {list.error !== null && <CodeErrorLine error={list.error} fallback="Couldn't load the runs." />}
      {list.data === null ? (
        list.error === null && <p className={EMPTY}>Loading…</p>
      ) : list.data.runs.length === 0 ? (
        <p className={EMPTY}>{scope === null ? 'No workflow runs yet' : `No workflow runs on ${scope} yet`}</p>
      ) : (
        <ul aria-label="Workflow runs" className="space-y-0.5">
          {list.data.runs.map((r) => {
            const state = STATE[runState(r)];
            return (
              <li key={r.id} data-run={r.id}>
                <button type="button" onClick={() => onOpen(r.id)} className="block w-full rounded-sm px-1.5 py-1 text-left hover:bg-[var(--bg-sunken)]">
                  <span className="block text-sm [overflow-wrap:anywhere]">{r.title || r.workflow}</span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-[var(--text-faint)]">
                    <span className={state.className}>{state.text}</span>
                    <span>{r.workflow}</span>
                    {scope === null && (
                      <span className="font-mono">
                        <bdi>{r.branch}</bdi>
                      </span>
                    )}
                    <span className="font-mono">{r.sha.slice(0, 7)}</span>
                    <span>{age(r.createdAt)}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function RunView({ app, run, tick, onBack }: { app: App; run: number; tick: number; onBack: () => void }): JSX.Element {
  const [reload, setReload] = useState(0);
  const loaded = useFetched(`run:${app.id}:${run}`, () => api.apps.runs.get(app.id, run), tick + reload);
  // After a re-run GitHub can go on calling the run completed for a moment, so it is asked a few more times anyway.
  const [nudges, setNudges] = useState(0);
  usePoll(loaded.error === null && (nudges > 0 || (loaded.data ? runState(loaded.data) === 'running' : false)), () => {
    setNudges((n) => Math.max(0, n - 1));
    setReload((n) => n + 1);
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [note, setNote] = useState<string | null>(null);

  const back = (
    <button type="button" onClick={onBack} aria-label="Back to checks" className="text-xs text-[var(--text-muted)] hover:text-[var(--text)]">
      <span aria-hidden="true">← Checks</span>
    </button>
  );
  const data = loaded.data;
  if (data === null) {
    return (
      <div className="space-y-2">
        {back}
        {loaded.error !== null ? <CodeErrorLine error={loaded.error} fallback="Couldn't load the run." /> : <p className={EMPTY}>Loading…</p>}
      </div>
    );
  }

  async function rerun(failed: boolean): Promise<void> {
    if (busy !== null) return;
    setBusy(failed ? 'failed' : 'all');
    setError(null);
    setNote(null);
    try {
      await api.apps.runs.rerun(app.id, run, failed);
      setNote(failed ? 'Asked GitHub to run the failed jobs again.' : 'Asked GitHub to run it again.');
      setNudges(RERUN_NUDGES);
      setReload((n) => n + 1);
    } catch (err) {
      console.error(`[otherbench-web] re-running workflow run ${run} failed:`, err);
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  const state = runState(data);
  const failedJobs = data.jobs.some((j) => runState(j) === 'failing');
  return (
    <div data-testid="run-detail" className="min-w-0 space-y-3">
      <div className="flex items-center gap-2">
        {back}
        <span className="flex-1" />
        <a
          href={data.url}
          onClick={(e) => {
            e.preventDefault();
            void openInBrowser(data.url);
          }}
          className="text-xs text-[var(--accent)] hover:underline"
        >
          Open on GitHub
        </a>
      </div>
      <div>
        <h3 className="text-sm font-medium [overflow-wrap:anywhere]">{data.title || data.workflow}</h3>
        <p className={MUTED}>
          <span data-testid="run-state" className={STATE[state].className}>
            {STATE[state].text}
          </span>
          {` · ${data.workflow} · `}
          <span className="font-mono">
            <bdi>{data.branch}</bdi>
          </span>
          {` · `}
          <span className="font-mono">{data.sha.slice(0, 7)}</span>
          {Number.isNaN(Date.parse(data.createdAt)) ? '' : ` · ${formatRelativeTime(Date.parse(data.createdAt))}`}
        </p>
      </div>
      {data.jobs.length === 0 ? (
        <p className={EMPTY}>No jobs yet</p>
      ) : (
        <ul aria-label="Jobs" className="space-y-1">
          {data.jobs.map((j, i) => {
            const js = STATE[runState(j)];
            return (
              <li key={`${j.name}:${i}`} className="flex items-baseline gap-2 text-sm">
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{j.name}</span>
                <span className="shrink-0 text-xs tabular-nums text-[var(--text-faint)]">{jobDuration(j)}</span>
                <span className={`shrink-0 text-xs ${js.className}`}>{js.text}</span>
                {j.url !== '' && (
                  <button type="button" aria-label={`Open the log of ${j.name}`} onClick={() => void openInBrowser(j.url)} className="shrink-0 text-xs text-[var(--accent)] hover:underline">
                    Log
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {state !== 'running' && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn px-2.5 py-1" disabled={busy !== null} onClick={() => void rerun(false)}>
            {busy === 'all' ? 'Asking…' : 'Re-run all jobs'}
          </button>
          {failedJobs && (
            <button type="button" className="btn px-2.5 py-1" disabled={busy !== null} onClick={() => void rerun(true)}>
              {busy === 'failed' ? 'Asking…' : 'Re-run failed jobs'}
            </button>
          )}
        </div>
      )}
      {note !== null && <p className={MUTED}>{note}</p>}
      {error !== null && <CodeErrorLine error={error} fallback="Couldn't run it again." />}
    </div>
  );
}
