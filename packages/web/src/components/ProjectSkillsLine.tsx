import { useEffect, useId, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import type { Chat } from '@otherbench/core/ports/store.js';
import type { WaitingSkills } from '@otherbench/core/types/skill-library.js';
import { ApiError, api } from '../state/api.js';
import { onAppEvent } from '../state/appEventListeners.js';
import { Overlay } from './Overlay.js';
import { SkillText } from './SkillText.js';

/** What the user put off, by folder and content, until the app is next opened. */
const putOff = new Set<string>();
const keyOf = (waiting: WaitingSkills): string => `${waiting.folder}\n${waiting.hash}`;

/**
 * Above the message box, one line when the chat's project has skills of its own that aren't allowed yet. It stops
 * nothing: replies go on without them. Nothing shows where they can't be allowed (a browser, a phone, a chat on another
 * machine).
 */
export function ProjectSkillsLine({ chat }: { chat: Chat }): JSX.Element | null {
  const [found, setFound] = useState<{ chatId: string; waiting: WaitingSkills | null } | null>(null);
  // What the open view shows. It stays as it was opened: what is allowed is what was read there.
  const [shown, setShown] = useState<WaitingSkills | null>(null);
  const { id, workspaceRoot, headMessageId } = chat;

  // Allowed in another pane or window: that may have been these.
  const [allowed, setAllowed] = useState(0);
  useEffect(() => onAppEvent((e) => e.type === 'project-skills-changed' && setAllowed((n) => n + 1)), []);

  // Again after each reply, which may have added one.
  useEffect(() => {
    if (!workspaceRoot) return;
    let gone = false;
    api.library.waiting(id).then(
      ({ waiting }) => !gone && setFound({ chatId: id, waiting }),
      () => !gone && setFound(null)
    );
    return () => {
      gone = true;
    };
  }, [id, workspaceRoot, headMessageId, allowed]);

  const waiting = workspaceRoot && found?.chatId === id ? found.waiting : null;
  const close = (): void => setShown(null);
  const view = shown && (
    <ProjectSkillsView
      key={shown.hash}
      chatId={id}
      waiting={shown}
      onLater={() => {
        putOff.add(keyOf(shown));
        close();
      }}
      onClose={close}
      onAllowed={() => {
        close();
        setFound({ chatId: id, waiting: null });
      }}
      onChanged={(now) => {
        setShown(now);
        setFound({ chatId: id, waiting: now });
      }}
    />
  );
  if (waiting === null || putOff.has(keyOf(waiting))) return view && createPortal(view, document.body);
  const count = waiting.skills.length;
  return (
    <>
      <div data-testid="project-skills-line" role="note" className="mx-4 mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-muted)]">
        <span>{count === 1 ? 'This project has a skill that waits for you to allow it.' : `This project has ${count} skills that wait for you to allow them.`}</span>
        <button type="button" className="btn px-2 py-0.5" onClick={() => setShown(waiting)}>
          Look at {count === 1 ? 'it' : 'them'}
        </button>
      </div>
      {view && createPortal(view, document.body)}
    </>
  );
}

function ProjectSkillsView(props: { chatId: string; waiting: WaitingSkills; onLater: () => void; onClose: () => void; onAllowed: () => void; onChanged: (now: WaitingSkills | null) => void }): JSX.Element {
  const { waiting } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const count = waiting.skills.length;

  async function allow(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.library.allow(props.chatId, waiting.hash);
      props.onAllowed();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't allow them. Try again.");
      setBusy(false);
    }
  }
  async function again(): Promise<void> {
    setError(null);
    try {
      props.onChanged((await api.library.waiting(props.chatId)).waiting);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't read them. Try again.");
    }
  }

  return (
    <Overlay label="This project's skills" testId="project-skills-view" onEscape={props.onClose}>
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-3">
        <h2 className="label-caps text-base">This project&rsquo;s skills</h2>
        <button type="button" aria-label="Close" data-autofocus="" onClick={props.onClose} className="shrink-0 rounded border border-[var(--border)] px-2 py-1 text-xs">
          ✕
        </button>
      </div>
      <div className="flex-1 overflow-y-auto p-4">
        <section className="max-w-3xl space-y-4 text-sm">
          <div className="space-y-1">
            <p>A skill is instructions your AIs will follow. Allow only what you trust. If anything in this folder changes, you are asked again.</p>
            <p className="font-mono text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">{waiting.folder}</p>
          </div>
          <ul className="space-y-2">
            {waiting.skills.map((skill) => (
              <WaitingSkill key={skill.name} skill={skill} />
            ))}
          </ul>
          {error && (
            <p role="alert" className="text-xs text-[var(--danger)]">
              {error}{' '}
              <button type="button" className="underline" onClick={() => void again()}>
                Look again
              </button>
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" aria-disabled={busy || undefined} onClick={() => void allow()} className="btn btn-primary px-2.5 py-1">
              {count === 1 ? 'Allow this skill' : `Allow these ${count} skills`}
            </button>
            <button type="button" onClick={props.onLater} className="btn px-2.5 py-1">
              Not now
            </button>
          </div>
        </section>
      </div>
    </Overlay>
  );
}

function WaitingSkill({ skill }: { skill: WaitingSkills['skills'][number] }): JSX.Element {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <li data-testid={`waiting-skill-${skill.name}`} className="space-y-2 rounded-sm border border-[var(--border)] p-3">
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1 basis-60">
          <h3 className="font-medium break-words">{skill.name}</h3>
          <p className="text-[var(--text-muted)] break-words">{skill.description}</p>
        </div>
        <button type="button" aria-expanded={open} aria-controls={open ? id : undefined} aria-label={`${open ? 'Hide' : 'View'} ${skill.name}`} onClick={() => setOpen(!open)} className="btn px-2 py-0.5 text-xs">
          {open ? 'Hide' : 'View'}
        </button>
      </div>
      {open && (
        <div id={id}>
          <SkillText skill={skill} />
        </div>
      )}
    </li>
  );
}
