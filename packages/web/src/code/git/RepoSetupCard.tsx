import { useEffect, useRef, useState, type JSX } from 'react';
import type { App } from '@otherbench/core/ports/store.js';
import type { AppRepoState, RemoteDiff } from '@otherbench/core/types/code.js';
import { isDesktop, pickFolder } from '../../desktop/bridge.js';
import { api, type CloneAppBody } from '../../state/api.js';
import { useOtherBenchStore } from '../../state/store.js';
import { CodeErrorLine } from '../CodeError.js';

const MUTED = 'text-xs text-[var(--text-muted)]';
/** How often a running clone's progress is read. */
const CLONE_POLL_MS = 1000;

function diffLine(d: RemoteDiff): string {
  if (d.kind === 'missing-here') return `${d.name} is not set in this folder`;
  if (d.kind === 'url-differs') return `${d.name} points somewhere else in this folder`;
  return `${d.name} is in this folder but not stored on the app`;
}

/**
 * What an app's folder needs before git can work in it on this machine (spec
 * 2026-12-08-git-tab-design, Stage 1), each behind a button: clone the repo
 * where the folder is missing or empty, make a folder with files a repo, or
 * settle remotes that differ from the stored ones. Nothing here happens
 * without a click. Renders nothing when there is nothing to do.
 *
 * A clone for an app whose folder doesn't resolve here first asks for a folder
 * on this machine: where the app's location is, or a folder to clone under.
 */
export function RepoSetupCard({ app, repo, onChanged }: { app: App; repo: AppRepoState; onChanged: (next: AppRepoState) => void }): JSX.Element | null {
  const upsertApp = useOtherBenchStore((s) => s.upsertApp);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [note, setNote] = useState<string | null>(null);
  const [path, setPath] = useState('');
  const folder = repo.folder;
  const working = busy !== null || repo.cloning;
  // A clone is running: started from this card, or seen running from another window.
  const cloning = busy === 'clone' || repo.cloning;
  const [progress, setProgress] = useState<string | null>(repo.cloneProgress ?? null);
  const [cancelling, setCancelling] = useState(false);
  const latestChanged = useRef(onChanged);
  useEffect(() => {
    latestChanged.current = onChanged;
  });
  // While it runs, git's latest progress line is read once a second. A clone watched from another window ends when
  // the server says it is no longer cloning, and the card then shows what is there now.
  useEffect(() => {
    if (!cloning) return;
    const started = busy === 'clone';
    const timer = setInterval(() => {
      api.apps.repo.get(app.id).then(
        (next) => {
          setProgress(next.cloneProgress ?? null);
          if (!next.cloning && !started) latestChanged.current(next);
        },
        () => {
          // The next tick asks again; the clone's own answer is what reports a failure.
        }
      );
    }, CLONE_POLL_MS);
    return () => {
      clearInterval(timer);
      setProgress(null);
      setCancelling(false);
    };
  }, [cloning, busy, app.id]);

  async function cancel(): Promise<void> {
    if (cancelling) return;
    setCancelling(true);
    try {
      await api.apps.repo.cloneCancel(app.id);
    } catch (err) {
      // Already finished, most likely: the clone's own answer says how it ended.
      console.error(`[otherbench-web] cancelling the clone of app ${app.id} failed:`, err);
      setCancelling(false);
    }
  }

  /** git's progress and a way to stop, under whichever Clone here button is showing. */
  const cloneStatus = cloning ? (
    <div data-testid="clone-progress" className="flex flex-wrap items-center gap-2">
      <span className="min-w-0 flex-1 font-mono text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">{progress ?? 'Starting…'}</span>
      <button type="button" className="btn shrink-0 px-2 py-0.5 text-xs" disabled={cancelling} onClick={() => void cancel()}>
        {cancelling ? 'Cancelling…' : 'Cancel'}
      </button>
    </div>
  ) : null;

  async function run(what: string, action: () => Promise<{ repo: AppRepoState; app?: App; note?: string }>): Promise<void> {
    if (working) return;
    setBusy(what);
    setError(null);
    setNote(null);
    try {
      const result = await action();
      if (result.app) upsertApp(result.app);
      setNote(result.note ?? null);
      onChanged(result.repo);
    } catch (err) {
      console.error(`[otherbench-web] ${what} failed for app ${app.id}:`, err);
      setError(err);
    } finally {
      setBusy(null);
    }
  }

  const clone = (body: CloneAppBody = {}): Promise<void> => run('clone', async () => ({ ...(await api.apps.repo.clone(app.id, body)), note: 'Cloned.' }));
  const from = repo.remotes.find((r) => r.name === repo.cloneRemote) ?? null;
  const others = repo.remotes.filter((r) => r.name !== repo.cloneRemote);
  const cloneLine =
    from === null
      ? null
      : `Clones from ${from.name}${others.length > 0 ? `, then adds ${others.map((r) => r.name).join(', ')}` : ''}. Uses this machine's own git sign-in.`;

  const browse = (title: string): void => {
    void pickFolder(title).then((picked) => {
      if (picked) setPath(picked);
    });
  };
  const pathField = (label: string, title: string): JSX.Element => (
    <div className="flex items-center gap-2">
      <input
        type="text"
        aria-label={label}
        placeholder="Folder on this machine"
        value={path}
        onChange={(e) => setPath(e.target.value)}
        className="min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-0.5 font-mono text-xs"
      />
      {isDesktop() && (
        <button type="button" className="btn shrink-0 px-2 py-0.5 text-xs" onClick={() => browse(title)}>
          Browse…
        </button>
      )}
    </div>
  );

  let body: JSX.Element | null = null;
  if (folder.state === 'empty') {
    body =
      from === null ? (
        <p className={MUTED}>This app&apos;s folder isn&apos;t on this machine, and no git remote is stored for it yet. Open the app on the machine that has its folder, with the Git tab on, and its remotes will come across.</p>
      ) : (
        <>
          <p className="text-sm">This app&apos;s folder isn&apos;t on this machine yet.</p>
          <p className="font-mono text-xs [overflow-wrap:anywhere]">
            <bdi>{folder.root}</bdi>
          </p>
          <div>
            <button type="button" className="btn btn-primary px-2.5 py-1" disabled={working} onClick={() => void clone()}>
              {busy === 'clone' || repo.cloning ? 'Cloning…' : 'Clone here'}
            </button>
          </div>
          {cloneStatus}
          <p className={MUTED}>{cloneLine}</p>
        </>
      );
  } else if (folder.state === 'needs-location') {
    body = (
      <>
        <p className="text-sm">{`This app is in ${folder.locationName}, which has no folder on this machine yet.`}</p>
        <p className={MUTED}>{`Choose where ${folder.locationName} is on this machine. The app is cloned into ${folder.subpath === '' ? 'it' : `"${folder.subpath}" inside it`}.`}</p>
        {pathField(`Where ${folder.locationName} is on this machine`, `Where is ${folder.locationName} on this machine?`)}
        {from !== null && (
          <div>
            <button type="button" className="btn btn-primary px-2.5 py-1" disabled={working || path.trim() === ''} onClick={() => void clone({ locationPath: path.trim() })}>
              {busy === 'clone' ? 'Cloning…' : 'Clone here'}
            </button>
          </div>
        )}
        {cloneStatus}
        <p className={MUTED}>{cloneLine ?? 'No git remote is stored for this app yet, so there is nothing to clone.'}</p>
      </>
    );
  } else if (folder.state === 'other-machine') {
    body = (
      <>
        <p className="text-sm">{`This app's folder is on ${folder.machine}.`}</p>
        <p className="font-mono text-xs [overflow-wrap:anywhere]">
          <bdi>{folder.path}</bdi>
        </p>
        <p className={MUTED}>{`Choose a folder on this machine to clone it under. It lands in "${folder.folderName}" inside that folder, and both machines keep their own path.`}</p>
        {pathField('Folder to clone under', 'Choose a folder to clone into')}
        {from !== null && (
          <div>
            <button type="button" className="btn btn-primary px-2.5 py-1" disabled={working || path.trim() === ''} onClick={() => void clone({ parentPath: path.trim() })}>
              {busy === 'clone' ? 'Cloning…' : 'Clone here'}
            </button>
          </div>
        )}
        {cloneStatus}
        <p className={MUTED}>{cloneLine ?? 'No git remote is stored for this app yet, so there is nothing to clone.'}</p>
      </>
    );
  } else if (folder.state === 'not-repo') {
    body = (
      <>
        <p className="text-sm">This app&apos;s folder has files in it but isn&apos;t a git repository.</p>
        <div>
          <button type="button" className="btn px-2.5 py-1" disabled={working} onClick={() => void run('init', async () => ({ ...(await api.apps.repo.init(app.id)), note: 'Made a repository.' }))}>
            {busy === 'init' ? 'Working…' : 'Make this a repo'}
          </button>
        </div>
        <p className={MUTED}>
          {repo.remotes.length > 0 ? `Runs git init and adds ${repo.remotes.map((r) => r.name).join(', ')}. Nothing is committed or pushed.` : 'Runs git init. Nothing is committed or pushed.'}
        </p>
      </>
    );
  } else if (folder.state === 'repo' && folder.differs.length > 0 && repo.remotes.length > 0) {
    const fixable = folder.differs.some((d) => d.kind !== 'not-stored');
    // Only the addresses shown below may be replaced, each with the new one shown.
    const changes = folder.differs.flatMap((d) => (d.kind === 'url-differs' && d.stored !== null ? [{ name: d.name, to: d.stored }] : []));
    body = (
      <>
        <p className="text-sm">This folder&apos;s remotes differ from the ones stored on the app.</p>
        <ul className={`list-disc pl-4 ${MUTED}`}>
          {folder.differs.map((d) => (
            <li key={`${d.name}:${d.kind}`}>
              {diffLine(d)}
              {/* Both addresses in full: the stored one may have come from another machine, and fixing replaces this folder's. */}
              {d.kind === 'url-differs' && d.stored !== null && d.here !== null && (
                <span data-testid={`remote-change-${d.name}`} className="mt-0.5 block font-mono [overflow-wrap:anywhere]">
                  <span className="block">{`this folder: ${d.here}`}</span>
                  <span className="block">{`fixing sets: ${d.stored}`}</span>
                </span>
              )}
              {d.kind === 'missing-here' && d.stored !== null && <span className="mt-0.5 block font-mono [overflow-wrap:anywhere]">{`fixing adds: ${d.stored}`}</span>}
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn px-2.5 py-1"
            disabled={working}
            onClick={() => void run('record', async () => ({ ...(await api.apps.repo.record(app.id)), note: "Stored this folder's remotes on the app." }))}
          >
            Use this folder&apos;s remotes
          </button>
          {fixable && (
            <button type="button" className="btn px-2.5 py-1" disabled={working} onClick={() => void run('apply', async () => ({ ...(await api.apps.repo.apply(app.id, changes)), note: 'Fixed this folder.' }))}>
              Fix this folder
            </button>
          )}
        </div>
        <p className={MUTED}>Fixing the folder adds what is missing and changes addresses. It never removes a remote.</p>
      </>
    );
  }

  if (body === null && error === null && note === null) return null;
  return (
    <section aria-label="Repository set-up" data-testid="repo-setup" className="space-y-2 rounded border border-[var(--border)] bg-[var(--bg)] p-3">
      {body}
      {note !== null && body === null && <p className={MUTED}>{note}</p>}
      {error !== null && <CodeErrorLine error={error} fallback="That didn't work." testId="repo-setup-error" />}
    </section>
  );
}
