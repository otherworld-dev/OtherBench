import { useEffect, useId, useRef, useState, type JSX, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Chat } from '@otherbench/core/ports/store.js';
import type { WaitingCommands, WaitingSkills } from '@otherbench/core/types/skill-library.js';
import { ApiError, api } from '../state/api.js';
import { onAppEvent } from '../state/appEventListeners.js';
import { Overlay } from './Overlay.js';
import { LeftOutForClaude, SkillText } from './SkillText.js';

/** What the user put off, by folder and content, until the app is next opened. */
const putOff = new Set<string>();
/** How many other files in a commands folder are named. */
const MAX_OTHERS = 50;
/** A project's skills and commands that wait: allowed apart, each with its own hash. */
interface Waiting {
  skills: WaitingSkills | null;
  commands: WaitingCommands | null;
}
type Kind = keyof Waiting;
const NONE: Waiting = { skills: null, commands: null };
const keyOf = (waiting: { folder: string; hash: string }): string => `${waiting.folder}\n${waiting.hash}`;
const isNone = (waiting: Waiting): boolean => waiting.skills === null && waiting.commands === null;
const readSkills = async (chatId: string): Promise<WaitingSkills | null> => (await api.library.waiting(chatId)).waiting;
const readCommands = async (chatId: string): Promise<WaitingCommands | null> => (await api.library.waitingCommands(chatId)).waiting;

/** "2 skills and 1 command". */
function countsOf({ skills, commands }: Waiting): string {
  const count = (n: number, one: string): string[] => (n === 0 ? [] : [`${n} ${one}${n === 1 ? '' : 's'}`]);
  return [...count(skills?.skills.length ?? 0, 'skill'), ...count(commands?.commands.length ?? 0, 'command')].join(' and ');
}

/**
 * Above the message box, one line when the chat's project has skills or commands of its own that aren't allowed yet. It
 * stops nothing: replies go on without them. Nothing shows where they can't be allowed (a browser, a phone, a chat on
 * another machine).
 */
export function ProjectSkillsLine({ chat }: { chat: Chat }): JSX.Element | null {
  const [found, setFound] = useState<{ chatId: string; waiting: Waiting } | null>(null);
  // What the open view shows. It stays as it was opened: what is allowed is what was read there.
  const [shown, setShown] = useState<Waiting | null>(null);
  const { id, workspaceRoot, headMessageId } = chat;

  // Allowed in another pane or window: that may have been these.
  const [allowed, setAllowed] = useState(0);
  useEffect(() => onAppEvent((e) => e.type === 'project-skills-changed' && setAllowed((n) => n + 1)), []);

  // Again after each reply, which may have added one.
  useEffect(() => {
    if (!workspaceRoot) return;
    let gone = false;
    // One that can't be read doesn't hide the other.
    void Promise.all([readSkills(id).catch(() => null), readCommands(id).catch(() => null)]).then(([skills, commands]) => !gone && setFound({ chatId: id, waiting: { skills, commands } }));
    return () => {
      gone = true;
    };
  }, [id, workspaceRoot, headMessageId, allowed]);

  const close = (): void => setShown(null);
  /** One kind as it is now, in the view and on the line: null once it is allowed or gone. */
  const set = (one: Partial<Waiting>): void => {
    setShown((now) => {
      const next = { ...(now ?? NONE), ...one };
      return now === null || isNone(next) ? null : next;
    });
    setFound((now) => (now?.chatId === id ? { chatId: id, waiting: { ...now.waiting, ...one } } : now));
  };
  const view = shown && (
    <WaitingView
      chatId={id}
      waiting={shown}
      onLater={() => {
        for (const one of [shown.skills, shown.commands]) if (one) putOff.add(keyOf(one));
        close();
      }}
      onClose={close}
      onNow={set}
    />
  );
  const all = workspaceRoot && found?.chatId === id ? found.waiting : NONE;
  const waiting: Waiting = {
    skills: all.skills && !putOff.has(keyOf(all.skills)) ? all.skills : null,
    commands: all.commands && !putOff.has(keyOf(all.commands)) ? all.commands : null,
  };
  if (isNone(waiting)) return view && createPortal(view, document.body);
  const usable = (waiting.skills?.skills.length ?? 0) + (waiting.commands?.commands.length ?? 0);
  const single = (usable || (waiting.commands?.broken.length ?? 0)) === 1;
  const says =
    usable === 0
      ? `This project has ${single ? 'a command file' : 'command files'} that can't be used.`
      : single
        ? `This project has a ${waiting.skills ? 'skill' : 'command'} that waits for you to allow it.`
        : `This project has ${countsOf(waiting)} that wait for you to allow them.`;
  return (
    <>
      <div data-testid="project-skills-line" role="note" className="mx-4 mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-muted)]">
        <span>{says}</span>
        <button type="button" className="btn px-2 py-0.5" onClick={() => setShown(waiting)}>
          Look at {single ? 'it' : 'them'}
        </button>
      </div>
      {view && createPortal(view, document.body)}
    </>
  );
}

function WaitingView(props: { chatId: string; waiting: Waiting; onLater: () => void; onClose: () => void; onNow: (one: Partial<Waiting>) => void }): JSX.Element {
  const { chatId, waiting: { skills, commands }, onNow } = props;
  const closeRef = useRef<HTMLButtonElement>(null);
  const label = `This project\u2019s ${[...(skills ? ['skills'] : []), ...(commands ? ['commands'] : [])].join(' and ')}`;
  /** The button that did it goes with its section. */
  const done = (kind: Kind): void => {
    closeRef.current?.focus();
    onNow({ [kind]: null });
  };
  return (
    <Overlay label={label.replace('\u2019', "'")} testId="project-skills-view" onEscape={props.onClose}>
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] px-4 py-3">
        <h2 className="label-caps text-base">{label}</h2>
        <button ref={closeRef} type="button" aria-label="Close" data-autofocus="" onClick={props.onClose} className="shrink-0 rounded border border-[var(--border)] px-2 py-1 text-xs">
          ✕
        </button>
      </div>
      <div className="flex-1 space-y-6 overflow-y-auto p-4">
        {skills && (
          <WaitingSection
            key={`skills ${skills.hash}`}
            about="A skill is instructions your AIs will follow. Allow only what you trust. If anything in this folder changes, you are asked again."
            folder={skills.folder}
            allowLabel={skills.skills.length === 1 ? 'Allow this skill' : `Allow these ${skills.skills.length} skills`}
            allow={() => api.library.allow(chatId, skills.hash)}
            again={async () => onNow({ skills: await readSkills(chatId) })}
            onAllowed={() => done('skills')}
          >
            {skills.skills.map((skill) => (
              <WaitingItem key={skill.name} testId={`waiting-skill-${skill.name}`} name={skill.name} description={skill.description} note={<LeftOutForClaude names={skill.leftOutForClaude} />}>
                <SkillText skill={skill} />
              </WaitingItem>
            ))}
          </WaitingSection>
        )}
        {commands && (
          <WaitingSection
            key={`commands ${commands.hash}`}
            about="A command is text that is sent to your AI when you type its name. Allow only what you trust. If anything in this folder changes, you are asked again."
            folder={commands.folder}
            allowLabel={commands.commands.length === 0 ? null : commands.commands.length === 1 ? 'Allow this command' : `Allow these ${commands.commands.length} commands`}
            allow={() => api.library.allowCommands(chatId, commands.hash)}
            again={async () => onNow({ commands: await readCommands(chatId) })}
            onAllowed={() => done('commands')}
            others={commands.others}
            broken={commands.broken}
          >
            {commands.commands.map(({ name, description, argumentHint, text }) => (
              <WaitingItem key={name} testId={`waiting-command-${name}`} name={`/${name}`} hint={argumentHint} description={description}>
                <SkillText skill={{ name: `/${name}`, text, textCut: false, paths: [], licenceText: null }} />
              </WaitingItem>
            ))}
          </WaitingSection>
        )}
        <button type="button" onClick={props.onLater} className="btn px-2.5 py-1 text-sm">
          Not now
        </button>
      </div>
    </Overlay>
  );
}

function WaitingSection(props: { about: string; folder: string; /** Null when there is nothing to allow. */ allowLabel: string | null; allow: () => Promise<void>; again: () => Promise<void>; onAllowed: () => void; others?: string[]; broken?: WaitingCommands['broken']; children: ReactNode }): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function allow(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await props.allow();
      props.onAllowed();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't allow them. Try again.");
      setBusy(false);
    }
  }
  async function again(): Promise<void> {
    setError(null);
    try {
      await props.again();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't read them. Try again.");
    }
  }

  return (
    <section className="max-w-3xl space-y-4 text-sm">
      <div className="space-y-1">
        <p>{props.about}</p>
        <p className="font-mono text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">{props.folder}</p>
      </div>
      <ul className="space-y-2">{props.children}</ul>
      {props.broken?.slice(0, MAX_OTHERS).map(({ name, problem }) => (
        <p key={name} className="[overflow-wrap:anywhere]">
          <span className="font-mono">{name}</span> can't be used. {problem}
        </p>
      ))}
      {props.others !== undefined && props.others.length > 0 && <p className="text-xs text-[var(--text-muted)] [overflow-wrap:anywhere]">Also in this folder, and not a command: {props.others.slice(0, MAX_OTHERS).join(', ')}{props.others.length > MAX_OTHERS && ` and ${props.others.length - MAX_OTHERS} more`}</p>}
      {error && (
        <p role="alert" className="text-xs text-[var(--danger)]">
          {error}{' '}
          <button type="button" className="underline" onClick={() => void again()}>
            Look again
          </button>
        </p>
      )}
      {props.allowLabel !== null && (
        <button type="button" aria-disabled={busy || undefined} onClick={() => void allow()} className="btn btn-primary px-2.5 py-1">
          {props.allowLabel}
        </button>
      )}
    </section>
  );
}

function WaitingItem({ testId, name, hint, description, note, children }: { testId: string; name: string; hint?: string; description: string; note?: ReactNode; children: ReactNode }): JSX.Element {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <li data-testid={testId} className="space-y-2 rounded-sm border border-[var(--border)] p-3">
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1 basis-60">
          <h3 className="font-medium break-words">
            {name}
            {hint && <span className="ml-1 font-mono font-normal text-[var(--text-faint)]">{hint}</span>}
          </h3>
          <p className="text-[var(--text-muted)] break-words">{description}</p>
          {note}
        </div>
        <button type="button" aria-expanded={open} aria-controls={open ? id : undefined} aria-label={`${open ? 'Hide' : 'View'} ${name}`} onClick={() => setOpen(!open)} className="btn px-2 py-0.5 text-xs">
          {open ? 'Hide' : 'View'}
        </button>
      </div>
      {open && <div id={id}>{children}</div>}
    </li>
  );
}
