import { useRef, useState, type JSX } from 'react';
import type { App } from '@otherbench/core/ports/store.js';
import type { GitRemotesView, GitStatus } from '@otherbench/core/types/code.js';
import { openInBrowser } from '../../desktop/bridge.js';
import { useChanged } from '../../lib/useChanged.js';
import { api } from '../../state/api.js';
import { CodeErrorLine } from '../CodeError.js';
import { savedPushRemote, savePushRemote, type GitView } from './gitTabState.js';
import { remoteStanding } from './RepoHeader.js';

type Form = 'push' | 'issue' | 'pull' | null;
type Outcome = { kind: 'ok'; text: string } | { kind: 'error'; error: unknown; fallback: string };

const GROUP = 'label-caps self-center text-[0.65rem] text-[var(--text-faint)]';
const FIELD = 'w-full rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-sm';

export interface GitActionsProps {
  app: App;
  view: GitView;
  /** The app's folder is a repo on this machine; without it there is nothing local to act on. */
  repoHere: boolean;
  /** The focused chat runs on another machine, so nothing here may change this machine's copy. */
  readOnly: boolean;
  /** GitHub is on and the app has a repo there. */
  github: boolean;
  /** The app's issues and pull requests come from a Gitea server: the GitHub actions don't apply, and its own are in the view. */
  gitea?: boolean;
  status: GitStatus | null;
  remotes: GitRemotesView | null;
  /** The base branch a new pull request starts with. */
  defaultBase: string | null;
  /** After any action, failed or not: fetch everything again. */
  onDone: () => void;
  onIssueCreated: (n: number) => void;
  onPullCreated: (n: number) => void;
}

/**
 * The Git tab's action bar (spec 2026-12-08-git-tab-design, Stage 3): the
 * actions for the view showing, grouped by where they act. Remote is Fetch,
 * Pull and Push on this machine's copy; GitHub is opening an issue or a pull
 * request. Committing and branches are in the Changes view itself.
 *
 * Push, with more than one remote, asks which one to push to, each with how
 * many commits it would get; "Don't ask again for this app" saves the answer
 * on this device, and "Push to…" asks again and can change or clear it. A
 * named push never changes an upstream the branch already has. Every failure
 * shows git's or gh's own words, and every action ends by refreshing.
 */
export function GitActions({ app, view, repoHere, readOnly, github, gitea = false, status, remotes, defaultBase, onDone, onIssueCreated, onPullCreated }: GitActionsProps): JSX.Element | null {
  const [form, setForm] = useState<Form>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const busyRef = useRef(false);
  // The saved push remote is read when the form opens or a push starts, and mirrored here to label the button.
  const [saved, setSaved] = useState<string | null>(() => savedPushRemote(app.id));
  const [pushTo, setPushTo] = useState<string | null>(null);
  const [remember, setRemember] = useState(false);
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [base, setBase] = useState('');
  const [draft, setDraft] = useState(false);

  if (useChanged([app.id])) {
    setForm(null);
    setOutcome(null);
    setSaved(savedPushRemote(app.id));
  }
  if (useChanged([view])) setForm(null);

  const remoteList = remotes?.remotes ?? [];
  const knownSaved = saved !== null && remoteList.some((r) => r.name === saved) ? saved : null;
  const localOff = readOnly || !repoHere;

  async function run(what: string, fallback: string, action: () => Promise<string>): Promise<boolean> {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(what);
    setOutcome(null);
    let ok = false;
    try {
      setOutcome({ kind: 'ok', text: await action() });
      ok = true;
    } catch (error) {
      console.error(`[otherbench-web] git tab ${what} failed for app ${app.id}:`, error);
      setOutcome({ kind: 'error', error, fallback });
    } finally {
      busyRef.current = false;
      setBusy(null);
      // A failed pull or push can still have moved something, so everything is read again either way.
      onDone();
    }
    return ok;
  }

  const fetchAll = (): void => void run('fetch', "Couldn't fetch.", async () => (await api.apps.git.fetch(app.id)).output.trim() || 'Fetched.');
  const pull = (): void => void run('pull', "Couldn't pull.", async () => (await api.apps.git.pull(app.id)).output.trim() || 'Pulled.');
  const pushPlain = (): void =>
    void run('push', "Couldn't push.", async () => (await (status?.upstream === null ? api.apps.git.push(app.id, { setUpstream: true }) : api.apps.git.push(app.id))).output.trim() || 'Pushed.');
  const pushNamed = (remote: string): Promise<boolean> => run('push', "Couldn't push.", async () => (await api.apps.git.push(app.id, { remote })).output.trim() || `Pushed to ${remote}.`);

  function openPushForm(): void {
    // Offered first: the saved one, else the branch's own upstream, else origin, else whichever git lists first.
    const upstream = remotes?.upstream?.split('/')[0];
    setPushTo(knownSaved ?? remoteList.find((r) => r.name === upstream)?.name ?? remoteList.find((r) => r.name === 'origin')?.name ?? remoteList[0]?.name ?? null);
    setRemember(knownSaved !== null);
    setForm('push');
  }
  function push(): void {
    // One remote and no upstream yet: push to that remote by name, since it needn't be called origin.
    const only = remoteList.length === 1 ? remoteList[0] : undefined;
    if (only && status?.upstream === null) return void pushNamed(only.name);
    if (remoteList.length <= 1) return pushPlain();
    if (knownSaved !== null) return void pushNamed(knownSaved);
    openPushForm();
  }
  async function confirmPush(): Promise<void> {
    if (pushTo === null) return;
    // Saved (or cleared) whether or not the push works: it is the answer to "which remote", not to this push.
    const next = remember ? pushTo : null;
    savePushRemote(app.id, next);
    setSaved(next);
    setForm(null);
    await pushNamed(pushTo);
  }

  function openForm(which: 'issue' | 'pull'): void {
    setTitle('');
    setText('');
    setDraft(false);
    setBase(defaultBase ?? '');
    setForm(which);
  }
  async function createIssue(): Promise<void> {
    let made = 0;
    const ok = await run('issue', "Couldn't open the issue.", async () => {
      made = (await api.apps.issues.create(app.id, { title: title.trim(), body: text })).number;
      return `Opened issue #${made}.`;
    });
    if (ok) {
      setForm(null);
      onIssueCreated(made);
    }
  }
  async function createPull(): Promise<void> {
    const head = status?.branch ?? '';
    let made = 0;
    const ok = await run('pull request', "Couldn't open the pull request.", async () => {
      made = (await api.apps.prs.create(app.id, { title: title.trim(), body: text, head, base: base.trim(), draft })).number;
      return `Opened pull request #${made}.`;
    });
    if (ok) {
      setForm(null);
      onPullCreated(made);
    }
  }

  const remoteButtons = (
    <>
      <span className={GROUP}>Remote</span>
      <button type="button" className="btn px-2 py-0.5 text-xs" disabled={localOff || busy !== null} onClick={fetchAll}>
        {busy === 'fetch' ? 'Fetching…' : 'Fetch'}
      </button>
      <button type="button" className="btn px-2 py-0.5 text-xs" disabled={localOff || busy !== null} onClick={pull}>
        {busy === 'pull' ? 'Pulling…' : 'Pull'}
      </button>
      <button type="button" data-testid="git-push" className="btn px-2 py-0.5 text-xs" disabled={localOff || busy !== null || remoteList.length === 0} onClick={push}>
        {busy === 'push' ? 'Pushing…' : knownSaved !== null && remoteList.length > 1 ? `Push to ${knownSaved}` : 'Push'}
      </button>
      {remoteList.length > 1 && (
        <button type="button" className="btn px-2 py-0.5 text-xs" disabled={localOff || busy !== null} aria-expanded={form === 'push'} onClick={() => (form === 'push' ? setForm(null) : openPushForm())}>
          Push to…
        </button>
      )}
    </>
  );

  let buttons: JSX.Element | null = null;
  if (view === 'changes' || view === 'commits' || view === 'branches') buttons = remoteButtons;
  else if (!github || gitea) buttons = null;
  else if (view === 'issues') {
    buttons = (
      <>
        <span className={GROUP}>GitHub</span>
        <button type="button" className="btn px-2 py-0.5 text-xs" disabled={busy !== null} aria-expanded={form === 'issue'} onClick={() => (form === 'issue' ? setForm(null) : openForm('issue'))}>
          New issue…
        </button>
      </>
    );
  } else if (view === 'pulls') {
    buttons = (
      <>
        <span className={GROUP}>GitHub</span>
        <button
          type="button"
          className="btn px-2 py-0.5 text-xs"
          disabled={busy !== null || localOff || !status?.branch}
          title={localOff || !status?.branch ? 'Needs this app’s folder on this machine, on a branch' : undefined}
          aria-expanded={form === 'pull'}
          onClick={() => (form === 'pull' ? setForm(null) : openForm('pull'))}
        >
          Open a pull request…
        </button>
      </>
    );
  } else {
    // The views that are read here and acted on at GitHub: each opens its own page there.
    const page = view === 'checks' ? 'actions' : view === 'releases' ? 'releases' : 'discussions';
    buttons = (
      <>
        <span className={GROUP}>GitHub</span>
        <button type="button" className="btn px-2 py-0.5 text-xs" onClick={() => void openInBrowser(`https://github.com/${app.githubRepo ?? ''}/${page}`)}>
          Open on GitHub
        </button>
      </>
    );
  }
  if (buttons === null && outcome === null) return null;

  return (
    <div data-testid="git-actions" className="shrink-0 space-y-2 border-t border-[var(--border)] bg-[var(--bg-raised)] px-3 py-2">
      {outcome?.kind === 'error' && <CodeErrorLine error={outcome.error} fallback={outcome.fallback} testId="git-action-error" />}
      {outcome?.kind === 'ok' && (
        <pre data-testid="git-output" className="max-h-24 overflow-y-auto whitespace-pre-wrap font-mono text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">
          {outcome.text}
        </pre>
      )}

      {form === 'push' && (
        <div role="group" aria-label="Push to" data-testid="push-form" className="space-y-1.5 rounded border border-[var(--border)] bg-[var(--bg)] p-2 text-sm">
          <p>{`Push ${status?.branch ?? 'this branch'} to which remote?`}</p>
          {remoteList.map((r) => (
            <label key={r.name} className="flex items-baseline gap-2">
              <input type="radio" name="push-remote" checked={pushTo === r.name} onChange={() => setPushTo(r.name)} />
              <span className="font-mono text-xs">{r.name}</span>
              <span className="text-xs text-[var(--text-muted)]">{remoteStanding(r).text}</span>
            </label>
          ))}
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            <span>Don&apos;t ask again for this app</span>
          </label>
          <div className="flex gap-2">
            <button type="button" className="btn btn-primary px-2.5 py-0.5 text-xs" disabled={pushTo === null || busy !== null || localOff} onClick={() => void confirmPush()}>
              {pushTo === null ? 'Push' : `Push to ${pushTo}`}
            </button>
            <button type="button" className="btn px-2.5 py-0.5 text-xs" onClick={() => setForm(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {(form === 'issue' || form === 'pull') && (
        <div role="group" aria-label={form === 'issue' ? 'New issue' : 'New pull request'} data-testid={`${form}-form`} className="space-y-1.5 rounded border border-[var(--border)] bg-[var(--bg)] p-2">
          {form === 'pull' && (
            <p className="text-xs text-[var(--text-muted)]">
              From <span className="font-mono">{status?.branch ?? ''}</span>, which has to be pushed to GitHub first.
            </p>
          )}
          <input type="text" aria-label="Title" placeholder="Title" value={title} onChange={(e) => setTitle(e.target.value)} className={FIELD} />
          <textarea aria-label="Description" placeholder="Description" rows={3} value={text} onChange={(e) => setText(e.target.value)} className={`${FIELD} resize-y`} />
          {form === 'pull' && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <label className="flex items-center gap-1.5">
                <span className="text-[var(--text-muted)]">Into</span>
                <input type="text" aria-label="Base branch" placeholder="base branch" value={base} onChange={(e) => setBase(e.target.value)} className="w-32 rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-0.5 font-mono" />
              </label>
              <label className="flex items-center gap-1.5">
                <input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} />
                <span>Draft</span>
              </label>
            </div>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              className="btn btn-primary px-2.5 py-0.5 text-xs"
              disabled={busy !== null || title.trim() === '' || (form === 'pull' && base.trim() === '')}
              onClick={() => void (form === 'issue' ? createIssue() : createPull())}
            >
              {form === 'issue' ? 'Open issue' : 'Open pull request'}
            </button>
            <button type="button" className="btn px-2.5 py-0.5 text-xs" onClick={() => setForm(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {buttons !== null && <div className="flex flex-wrap items-center gap-1.5">{buttons}</div>}
      {readOnly && (view === 'changes' || view === 'commits' || view === 'branches') && <p className="text-xs text-[var(--text-muted)]">This chat runs on another machine, so fetch, pull and push are off here.</p>}
    </div>
  );
}
