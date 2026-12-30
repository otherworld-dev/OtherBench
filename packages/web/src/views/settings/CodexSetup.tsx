import { useCallback, useEffect, useId, useRef, useState, type JSX, type ReactNode, type RefObject } from 'react';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { isDesktop, openInBrowser, pickFolder } from '../../desktop/bridge.js';
import { ApiError, api } from '../../state/api.js';
import type { CodexInstallView, CodexSignInView } from '@otherbench/core/types/codex.js';

/** How often an install or a sign-in under way is asked about. */
export const CODEX_POLL_MS = 1500;

const HINT = 'text-xs text-[var(--text-muted)]';
const BUTTON = 'btn px-2.5 py-1';
const PRIMARY = 'btn btn-primary px-2.5 py-1';

const textOf = (err: unknown, fallback: string): string => (err instanceof ApiError ? err.message : fallback);

/** What `read` last answered, read again every `CODEX_POLL_MS` while `busy` says so. An answer to an older question is dropped. */
function useFollowed<T>(read: () => Promise<T>, busy: (now: T) => boolean): { now: T | null; failed: unknown; reload: () => Promise<void>; set: (next: T) => void } {
  const [now, setNow] = useState<T | null>(null);
  const [failed, setFailed] = useState<unknown>(null);
  const asked = useRef(0);
  const set = useCallback((next: T) => {
    asked.current++;
    setNow(next);
    setFailed(null);
  }, []);
  // State is set in the callbacks, after the read: none of it synchronously in the effect that asks on open.
  const reload = useCallback((): Promise<void> => {
    const mine = ++asked.current;
    return read().then(
      (next) => {
        if (mine === asked.current) set(next);
      },
      (err: unknown) => {
        if (mine === asked.current) setFailed(err);
      }
    );
  }, [read, set]);
  useEffect(() => {
    void reload();
  }, [reload]);
  const follow = now !== null && busy(now);
  useEffect(() => {
    if (!follow) return;
    const timer = setInterval(() => void reload(), CODEX_POLL_MS);
    return () => clearInterval(timer);
  }, [follow, reload]);
  return { now, failed, reload, set };
}

function Section({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  const id = useId();
  return (
    <section aria-labelledby={id} className="min-w-0 space-y-2 rounded border border-[var(--border)] p-3 text-sm">
      <h4 id={id} className="text-sm font-semibold">
        {title}
      </h4>
      {children}
    </section>
  );
}

function Problem({ children }: { children: ReactNode }): JSX.Element {
  return (
    <p role="alert" className="text-sm text-[var(--danger)] [overflow-wrap:anywhere]">
      {children}
    </p>
  );
}

/**
 * A Codex connection's own part of its form (Settings, Connections): installing Codex on this machine and signing in
 * with ChatGPT. Both are done only in the desktop app at this machine, which the server holds to.
 */
export function CodexSetup({ connectionId, hasKey }: { connectionId: string | null; hasKey: boolean }): JSX.Element {
  const install = useFollowed(api.codex.install, (now) => now.install.state === 'installing');
  const elsewhere = install.failed instanceof ApiError && install.failed.status === 403;
  return (
    <div data-testid="codex-setup" className="space-y-3">
      {elsewhere ? (
        <p className={HINT}>Codex is installed and signed in to at the computer that runs OtherBench, in its desktop app.</p>
      ) : (
        <>
          <Section title="Codex on this computer">
            {install.now ? <Install view={install.now} onView={install.set} /> : install.failed ? <Problem>{textOf(install.failed, "Couldn't find out whether Codex is installed.")}</Problem> : <p className={HINT}>Looking…</p>}
          </Section>
          <Section title="Sign in">
            {connectionId === null ? <p className={HINT}>Save this connection first. Then you can sign in with ChatGPT. You can also use an API key from OpenAI, below.</p> : <SignIn key={connectionId} connectionId={connectionId} hasKey={hasKey} />}
          </Section>
        </>
      )}
    </div>
  );
}

/** What to use another profile or folder for, below the rest of a Codex connection's form. The server refuses each in words too. */
export function CodexCantYet(): JSX.Element {
  return (
    <Section title="What Codex can't do yet">
      <p>These need another profile for now:</p>
      <ul className={`${HINT} list-disc space-y-0.5 pl-5`}>
        <li>Auto mode: nothing checks what Codex does but you, so it asks.</li>
        <li>Plan mode: Codex can&rsquo;t yet be made to wait for a plan to be approved.</li>
        <li>Schedules: nobody is there to answer what Codex asks.</li>
        <li>Jobs and Guided chats: OtherBench can&rsquo;t yet hold Codex to the limits they need.</li>
      </ul>
      <p>Some folders it can&rsquo;t be kept to, and a chat there says so instead of starting:</p>
      <ul className={`${HINT} list-disc space-y-0.5 pl-5`}>
        <li>A whole drive, a folder on another computer, or a path with [ or ] in it. Choose a folder on a drive letter, or rename it.</li>
        <li>
          A folder where a setup file or folder, such as CLAUDE.md, AGENTS.md, .claude or .git, is a link to somewhere else: Codex could put its own in its place. Put the real one there, or
          use a profile with files read-only.
        </li>
      </ul>
    </Section>
  );
}

/** Puts the focus back once a question has closed: on what opened it, or, when that is gone, on the first button there now. */
function useFocusBack(asking: boolean): { within: RefObject<HTMLDivElement | null>; opener: RefObject<HTMLButtonElement | null> } {
  const within = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current && !asking) (opener.current ?? within.current?.querySelector('button'))?.focus();
    asked.current = asking;
  }, [asking]);
  return { within, opener };
}

function Install({ view, onView }: { view: CodexInstallView; onView: (next: CodexInstallView) => void }): JSX.Element {
  // Null where Codex was never installed: OtherBench suggests no folder, as it is a big one and the drive is the user's choice.
  const [folder, setFolder] = useState(view.triedFolder ?? view.folder ?? '');
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [moving, setMoving] = useState(false);
  const folderId = useId();
  const roomId = useId();
  const { within, opener } = useFocusBack(asking);
  const { install, version, canChange } = view;

  async function start(): Promise<void> {
    setStarting(true);
    setProblem(null);
    try {
      onView(await api.codex.startInstall(folder.trim()));
      setMoving(false);
    } catch (err) {
      setProblem(textOf(err, "The install didn't start. Try again."));
    } finally {
      setStarting(false);
    }
  }
  async function browse(): Promise<void> {
    const picked = await pickFolder('Choose a folder for Codex').catch(() => null);
    if (picked) setFolder(picked);
  }

  if (install.state === 'unsupported') return <p>{install.reason}</p>;
  if (install.state === 'installing')
    return (
      <>
        <p role="status">Downloading and unpacking Codex {version}… You can leave this page.</p>
        <div role="progressbar" aria-label="Installing Codex" aria-valuenow={install.percent} aria-valuemin={0} aria-valuemax={100} className="h-2 overflow-hidden rounded bg-[var(--bg-sunken)]">
          <div className="h-full bg-[var(--accent)]" style={{ width: `${install.percent}%` }} />
        </div>
      </>
    );

  const ready = install.state === 'ready';
  return (
    <div ref={within} className="space-y-2">
      {ready && (
        <p className="[overflow-wrap:anywhere]">
          Codex {version} is installed in {view.folder}.
        </p>
      )}
      {install.state === 'missing' && <p>Codex isn&rsquo;t installed yet. It is OpenAI&rsquo;s own program, which does the work in a Codex chat.</p>}
      {install.state === 'wrong_version' && (
        <p>
          OtherBench needs Codex {version}, but {install.found} is installed.
        </p>
      )}
      {install.state === 'failed' && <Problem>{install.reason}</Problem>}
      {view.lastFailure && !(install.state === 'failed' && install.reason === view.lastFailure) && <Problem>{view.lastFailure}</Problem>}
      {!canChange && <p className={HINT}>Codex can be installed and removed only in the OtherBench desktop app on this computer.</p>}
      {canChange && (!ready || moving) && (
        <>
          <p className={HINT}>
            {view.downloadMb} MB to download, {view.unpackedMb} MB on disk. Licence: {view.licence}.
          </p>
          <label htmlFor={folderId} className="block text-xs font-medium text-[var(--text-muted)]">
            Folder
          </label>
          <div className="flex flex-wrap gap-2">
            <input id={folderId} value={folder} onChange={(e) => setFolder(e.target.value)} spellCheck={false} aria-describedby={view.folder === null ? roomId : undefined} className="min-w-0 flex-1 basis-48 rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1" />
            {isDesktop() && (
              <button type="button" onClick={() => void browse()} className={BUTTON}>
                Browse…
              </button>
            )}
          </div>
          {view.folder === null ? (
            <p id={roomId} className={HINT}>
              Choose a folder with about {Math.ceil((view.downloadMb + view.unpackedMb) / 100) * 100} MB free, on any drive.
            </p>
          ) : (
            <p className={HINT}>Copies in other folders stay where they are.</p>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => void start()} disabled={starting || folder.trim() === ''} className={PRIMARY}>
              Install Codex
            </button>
            {ready && (
              <button type="button" onClick={() => setMoving(false)} className={BUTTON}>
                Keep it where it is
              </button>
            )}
          </div>
        </>
      )}
      {canChange && ready && !moving && (
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => setMoving(true)} className={BUTTON}>
            Use another folder
          </button>
          <button ref={opener} type="button" onClick={() => setAsking(true)} className={BUTTON}>
            Remove Codex
          </button>
        </div>
      )}
      {problem && <Problem>{problem}</Problem>}
      {asking && (
        <ConfirmDialog
          title="Remove Codex from this computer?"
          message="Codex chats can't be answered until it is installed again. Your chats and sign-ins stay, and so do copies in other folders."
          confirmLabel="Remove"
          onConfirm={async () => {
            onView(await api.codex.removeInstall());
            setAsking(false);
          }}
          onCancel={() => setAsking(false)}
        />
      )}
    </div>
  );
}

function SignIn({ connectionId, hasKey }: { connectionId: string; hasKey: boolean }): JSX.Element {
  const read = useCallback(() => api.codex.signIn(connectionId), [connectionId]);
  const { now, failed, reload } = useFollowed<CodexSignInView>(read, (view) => view.waiting);
  // The address of the sign-in this page started. It holds no token.
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);

  const { within, opener } = useFocusBack(asking);

  // A key was saved or taken away in the form around this.
  const seenKey = useRef(hasKey);
  useEffect(() => {
    if (seenKey.current === hasKey) return;
    seenKey.current = hasKey;
    void reload();
  }, [hasKey, reload]);

  const open = (address: string): Promise<void> => openInBrowser(address).catch(() => setProblem("Your browser didn't open. Choose “Open the page again”, or stop waiting and try once more."));

  async function act(run: () => Promise<void>): Promise<void> {
    setBusy(true);
    setProblem(null);
    setSaid(null);
    try {
      await run();
    } catch (err) {
      setProblem(textOf(err, "That didn't work. Try again."));
    }
    await reload();
    setBusy(false);
  }
  const start = (): Promise<void> =>
    act(async () => {
      const { url: address } = await api.codex.startSignIn(connectionId);
      setUrl(address);
      await open(address);
    });

  if (now === null) return failed ? <Problem>{textOf(failed, "Couldn't find out how this connection is signed in.")}</Problem> : <p className={HINT}>Looking…</p>;
  const { account, waiting, canChange } = now;
  const shown = problem ?? now.problem;
  const mayStart = !waiting && account.via !== 'plan';
  return (
    <div ref={within} className="space-y-2">
      <p role="status" className="[overflow-wrap:anywhere]">
        {waiting
          ? "Finish the sign-in in your browser. This page will show when it's done."
          : account.via === 'plan'
            ? `Signed in with ChatGPT${account.email ? ` as ${account.email}` : ''}.`
            : account.via === 'api_key'
              ? "Using this connection's API key."
              : account.via === 'expired'
                ? 'Your ChatGPT sign-in has ended. Sign in again.'
                : 'Not signed in.'}
      </p>
      {said && (
        <p role="status" className={HINT}>
          {said}
        </p>
      )}
      {shown && <Problem>{shown}</Problem>}
      {!canChange && <p className={HINT}>Signing in and out is done only in the OtherBench desktop app on this computer.</p>}
      {canChange && (
        <div className="flex flex-wrap gap-2">
          {mayStart && (
            <button type="button" onClick={() => void start()} disabled={busy} className={PRIMARY}>
              Continue with ChatGPT
            </button>
          )}
          {waiting && url && (
            <button type="button" onClick={() => void open(url)} className={BUTTON}>
              Open the page again
            </button>
          )}
          {waiting && (
            <button type="button" onClick={() => void act(() => api.codex.cancelSignIn(connectionId))} disabled={busy} className={BUTTON}>
              Stop waiting
            </button>
          )}
          {!waiting && (account.via === 'plan' || account.via === 'expired' || shown !== null) && (
            <button ref={opener} type="button" onClick={() => setAsking(true)} disabled={busy} className={BUTTON}>
              Sign out
            </button>
          )}
        </div>
      )}
      {canChange && mayStart && account.via !== 'api_key' && <p className={HINT}>Uses your ChatGPT plan. Or use an API key from OpenAI, below, which is paid for by use.</p>}
      {hasKey && account.via === 'plan' && <p className={HINT}>The API key below is used only once you sign out.</p>}
      {asking && (
        <ConfirmDialog
          title="Sign out of ChatGPT here?"
          message={`Codex replies that are running on this connection are stopped.${hasKey ? ' Codex chats will then use your API key, which OpenAI bills by use.' : ''}`}
          confirmLabel="Sign out"
          onConfirm={async () => {
            setSaid(null);
            const { revoked } = await api.codex.signOut(connectionId);
            setProblem(null);
            setSaid(revoked ? 'Signed out.' : "Signed out here. OpenAI didn't confirm it. To be sure, end OtherBench's access in your ChatGPT settings.");
            setAsking(false);
            await reload();
          }}
          onCancel={() => {
            setAsking(false);
            void reload();
          }}
        />
      )}
    </div>
  );
}
