import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type { AllowedProject } from '@otherbench/core/types/skill-library.js';
import { ApiError, api } from '../../state/api.js';
import { onAppEvent } from '../../state/appEventListeners.js';

const STATE: Record<AllowedProject['state'], string | null> = {
  there: null,
  gone: "This folder isn't there any more.",
  elsewhere: "It is on another computer, so OtherBench didn't look at it.",
};

/** The projects whose own skills (or commands) were allowed, each to be taken back. Nothing when there is none. */
export function AllowedProjects({ kind, canChange }: { kind: AllowedProject['kind']; canChange: boolean }): JSX.Element {
  const [projects, setProjects] = useState<AllowedProject[]>([]);
  const [said, setSaid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLUListElement>(null);
  /** Which row's button was used last: the focus goes to the one now there, else to the heading. */
  const used = useRef<number | null>(null);

  /** The last look: an earlier one that ends after it is dropped. */
  const looks = useRef(0);
  const read = useCallback((): Promise<void> => {
    const mine = ++looks.current;
    return api.library.allowed().then(
      (now) => {
        if (mine === looks.current) setProjects(now.projects);
      },
      (err: unknown) => console.error('[otherbench-web] failed to load the allowed projects:', err)
    );
  }, []);
  useEffect(() => {
    void read();
    return onAppEvent((e) => e.type === 'project-skills-changed' && void read());
  }, [read]);

  const mine = projects.filter((one) => one.kind === kind);

  useEffect(() => {
    if (used.current === null || busy) return;
    const buttons = list.current?.querySelectorAll('button') ?? [];
    (buttons[Math.min(used.current, buttons.length - 1)] ?? heading.current)?.focus();
    used.current = null;
  }, [busy]);

  async function takeBack(one: AllowedProject, at: number): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      setProjects((await api.library.takeBack(one.folder)).projects);
      setSaid(`Taken back. The ${kind} of ${one.project} aren't used from the next reply on.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't take that back. Try again.");
      // What is listed may be out of date.
      await read();
    } finally {
      used.current = at;
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      {(mine.length > 0 || said !== null || error !== null) && (
        <>
          <h3 ref={heading} tabIndex={-1} className="text-sm font-semibold outline-none">
            Projects you have allowed
          </h3>
          {mine.length > 0 && <p className="text-xs text-[var(--text-muted)]">Their own {kind} are used in their chats, until you take that back or the files change.</p>}
          <ul ref={list} className="space-y-1">
            {mine.map((one, at) => (
              <li key={one.folder} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  <span className="font-mono text-xs">{one.project}</span>
                  {STATE[one.state] !== null && <span className="block text-xs text-[var(--text-muted)]">{STATE[one.state]}</span>}
                </span>
                {canChange && (
                  <button type="button" aria-label={`Take back ${one.project}`} aria-disabled={busy || undefined} onClick={() => void takeBack(one, at)} className="btn px-2 py-0.5 text-xs">
                    Take back
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      <p role="status" className={`text-xs text-[var(--text-muted)] [overflow-wrap:anywhere] ${said === null ? 'sr-only' : ''}`}>
        {said}
      </p>
      {error && (
        <p role="alert" className="text-xs text-[var(--danger)]">
          {error}
        </p>
      )}
    </div>
  );
}
