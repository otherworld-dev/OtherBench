import { useCallback, useEffect, useId, useRef, useState, type JSX } from 'react';
import { readableText } from '@otherbench/core/domain/card-text.js';
import { checkCommandDraft, fillCommand, MAX_ARGUMENT_HINT, type CommandDraft } from '@otherbench/core/domain/commands.js';
import { MAX_SKILL_DESCRIPTION } from '@otherbench/core/domain/skills.js';
import type { CommandLibraryView, LibraryCommand } from '@otherbench/core/types/skill-library.js';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { SkillText } from '../../components/SkillText.js';
import { ApiError, api } from '../../state/api.js';
import { onAppEvent } from '../../state/appEventListeners.js';
import { AllowedProjects } from './AllowedProjects.js';

const HEADING = 'text-sm font-semibold';
const HINT = 'text-xs text-[var(--text-muted)]';
const INPUT = 'w-full rounded border border-[var(--border)] bg-[var(--bg-raised)] px-2 py-1';
const SMALL = 'btn px-2 py-0.5 text-xs';
const BOX = 'max-h-60 overflow-auto rounded-sm border border-[var(--border)] bg-[var(--bg-sunken)] px-2 py-1.5 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]';

const errorText = (err: unknown, fallback: string): string => (err instanceof ApiError ? err.message : fallback);
const claudeToo = (name: string): string => `Claude Code has a /${name} too. Yours will be used instead of Claude Code's.`;

/** Settings > Commands: the text sent for `/name`, for every AI on this machine. `onUnsaved`: whether the form holds text that isn't saved. */
export function CommandsPanel({ onUnsaved }: { onUnsaved: (unsaved: boolean) => void }): JSX.Element {
  const [library, setLibrary] = useState<CommandLibraryView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  /** The command the form is open for, as it was then; 'new' for another. */
  const [editing, setEditing] = useState<LibraryCommand | 'new' | null>(null);
  const [deleting, setDeleting] = useState<LibraryCommand | null>(null);
  /** A delete that was refused because the file is another now, or gone: the reason, and where the command is still there its row is opened. */
  const [refused, setRefused] = useState<{ name: string; why: string; there: boolean; at: number } | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  /** Where the focus goes once the form or the question has closed: a row's button, or null for Add. */
  const focusNext = useRef<{ button: string | null } | null>(null);
  useEffect(() => {
    if (editing !== null || deleting !== null || focusNext.current === null) return;
    const { button } = focusNext.current;
    focusNext.current = null;
    ((button === null ? undefined : buttons.current.get(button)) ?? addButton.current)?.focus();
  }, [editing, deleting]);

  /** The last look: an earlier one that ends after it, or after a save, is dropped. */
  const looks = useRef(0);
  const read = useCallback((): Promise<CommandLibraryView | null> => {
    const mine = ++looks.current;
    return api.library.commands().then(
      (now) => {
        if (mine === looks.current) {
          setLibrary(now);
          setError(null);
          // Said to be gone, and there again.
          setRefused((was) => (was && !was.there && now.commands.some((one) => one.name === was.name) ? null : was));
        }
        return now;
      },
      (err: unknown) => {
        console.error('[otherbench-web] failed to load the commands:', err);
        if (mine === looks.current) setError(errorText(err, "Couldn't load the commands."));
        return null;
      }
    );
  }, []);
  useEffect(() => {
    void read();
    // Saved or deleted in another window, or from a card.
    return onAppEvent((e) => e.type === 'project-skills-changed' && void read());
  }, [read]);

  function edit(command: LibraryCommand | 'new'): void {
    setRefused(null);
    setEditing(command);
  }
  /** Deletes the command as it was shown. When it is another by now, that is shown, and only another click deletes it. */
  async function remove(command: LibraryCommand): Promise<void> {
    try {
      const { to } = await api.library.deleteCommand(command.name, command.version);
      setSaid(`Deleted /${command.name}. Its file is now ${to}`);
      setRefused(null);
      close(null);
    } catch (err) {
      const now = err instanceof ApiError ? await read() : null;
      const there = now?.commands.find((one) => one.name === command.name);
      if (now === null || there?.version === command.version) throw err;
      setSaid(null);
      setRefused({ name: command.name, why: errorText(err, ''), there: there !== undefined, at: looks.current });
      close(there ? `delete ${command.name}` : null);
      return;
    }
    await read();
  }

  function close(button: string | null): void {
    focusNext.current = { button };
    setEditing(null);
    setDeleting(null);
  }
  const keep = (key: string) => (button: HTMLButtonElement | null) => {
    if (button) buttons.current.set(key, button);
    else buttons.current.delete(key);
  };

  return (
    <section className="max-w-3xl space-y-6 text-sm">
      <div className="space-y-2">
        <h3 className={HEADING}>Commands</h3>
        <p className={HINT}>
          A command is text you send by typing its name after a slash, such as <span className="font-mono">/release</span>. The ones here are on this computer and work with every AI in OtherBench. A
          project can have its own as well, in <span className="font-mono">.agents/commands</span>: open a chat in that project to allow them.
        </p>
      </div>

      {error && (
        <p data-testid="commands-error" role="alert" className="text-xs text-[var(--danger)]">
          {error}
        </p>
      )}
      {refused && !refused.there && (
        <p role="alert" className="text-xs text-[var(--danger)] [overflow-wrap:anywhere]">
          {refused.why}
        </p>
      )}
      <p role="status" data-testid="commands-said" className={`text-xs text-[var(--text-muted)] [overflow-wrap:anywhere] ${said ? '' : 'sr-only'}`}>
        {said}
      </p>

      {library && editing !== null && (
        <CommandForm
          command={editing === 'new' ? null : editing}
          library={library}
          onUnsaved={onUnsaved}
          read={read}
          onClose={() => close(editing === 'new' ? null : `edit ${editing.name}`)}
          onSaved={(now, name) => {
            looks.current++;
            setLibrary(now);
            setSaid(`Saved /${name}.`);
            close(editing === 'new' ? null : `edit ${name}`);
          }}
        />
      )}
      {library && editing === null && (
        <>
          {library.canChange ? (
            <button ref={addButton} type="button" onClick={() => edit('new')} className="btn btn-primary px-2.5 py-1">
              Add a command
            </button>
          ) : (
            <p className={HINT}>Commands can be changed only in the OtherBench desktop app.</p>
          )}
          {library.problems.length > 0 && (
            <ul data-testid="commands-problems" className="space-y-1 text-xs text-[var(--warn)]">
              {library.problems.map((p) => (
                <li key={`${p.path} ${p.problem}`} className="[overflow-wrap:anywhere]">
                  <span className="font-mono">{p.path}</span>: {p.problem}
                </li>
              ))}
            </ul>
          )}
          {library.commands.length === 0 ? (
            library.problems.length === 0 && <p className="text-[var(--text-faint)]">There are no commands yet.</p>
          ) : (
            <ul data-testid="commands-list" className="space-y-2">
              {library.commands.map((command) => (
                <CommandRow
                  // Another key for a refusal, so the row starts open.
                  key={refused?.name === command.name ? `${command.name} ${refused.at}` : command.name}
                  command={command}
                  refused={refused?.name === command.name ? refused.why : null}
                  canChange={library.canChange}
                  keep={keep}
                  onEdit={() => edit(command)}
                  onDelete={() => setDeleting(command)}
                />
              ))}
            </ul>
          )}
          <AllowedProjects kind="commands" canChange={library.canChange} />
        </>
      )}
      {!library && !error && <p className="text-[var(--text-faint)]">Loading…</p>}

      {deleting && library && (
        <ConfirmDialog
          title={`Delete /${deleting.name}?`}
          message={`Its file goes to ${library.replacedFolder}, in case you want it back.`}
          confirmLabel="Delete"
          onCancel={() => close(`delete ${deleting.name}`)}
          onConfirm={() => remove(deleting)}
        />
      )}
    </section>
  );
}

interface CommandRowProps {
  command: LibraryCommand;
  /** Why it wasn't deleted: it is another now, so it is shown at once. */
  refused: string | null;
  canChange: boolean;
  keep: (key: string) => (button: HTMLButtonElement | null) => void;
  onEdit: () => void;
  onDelete: () => void;
}

function CommandRow({ command, refused, canChange, keep, onEdit, onDelete }: CommandRowProps): JSX.Element {
  const [open, setOpen] = useState(refused !== null);
  const id = useId();
  const name = `/${command.name}`;
  return (
    <li data-testid={`command-${command.name}`} className="space-y-2 rounded-sm border border-[var(--border)] p-3">
      <div className="space-y-1">
        <h4 className="font-medium break-words">
          {name}
          {command.argumentHint !== '' && <span className="ml-1 font-mono font-normal text-[var(--text-faint)]">{command.argumentHint}</span>}
        </h4>
        <p className="line-clamp-3 break-words text-[var(--text-muted)]" title={command.description}>
          {command.description}
        </p>
        {command.claudeToo && <p className={HINT}>{claudeToo(command.name)}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" aria-expanded={open} aria-controls={open ? id : undefined} aria-label={`${open ? 'Hide' : 'View'} ${name}`} onClick={() => setOpen(!open)} className={SMALL}>
          {open ? 'Hide' : 'View'}
        </button>
        {canChange && (
          <>
            <button ref={keep(`edit ${command.name}`)} type="button" aria-label={`Edit ${name}`} onClick={onEdit} className={SMALL}>
              Edit
            </button>
            <button ref={keep(`delete ${command.name}`)} type="button" aria-label={`Delete ${name}`} onClick={onDelete} className={SMALL}>
              Delete
            </button>
          </>
        )}
      </div>
      {refused !== null && (
        <p role="alert" className="text-xs text-[var(--danger)] [overflow-wrap:anywhere]">
          {refused} This is what is there now.
        </p>
      )}
      {open && (
        <div id={id}>
          <SkillText skill={{ name, text: readableText(command.instructions), textCut: false, paths: [], licenceText: null }} />
        </div>
      )}
    </li>
  );
}

interface CommandFormProps {
  /** Null for a new one. */
  command: LibraryCommand | null;
  library: CommandLibraryView;
  onUnsaved: (unsaved: boolean) => void;
  read: () => Promise<CommandLibraryView | null>;
  onClose: () => void;
  onSaved: (library: CommandLibraryView, name: string) => void;
}

function CommandForm({ command, library, onUnsaved, read, onClose, onSaved }: CommandFormProps): JSX.Element {
  const [draft, setDraft] = useState<CommandDraft>(() => ({ name: command?.name ?? '', description: command?.description ?? '', argumentHint: command?.argumentHint ?? '', instructions: command?.instructions ?? '' }));
  const [first] = useState(draft);
  /** The version a save may take the place of; null: there must be none. It moves only once the user has been shown what is there. */
  const [seen, setSeen] = useState(command?.version ?? null);
  /** What was on disk when a save was refused: another text, or null when the file was gone, or (`unusable`) is no command any more. */
  const [onDisk, setOnDisk] = useState<{ now: LibraryCommand | null; unusable: boolean } | null>(null);
  const [tryWith, setTryWith] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const unsaved = (Object.keys(first) as (keyof CommandDraft)[]).some((key) => draft[key] !== first[key]);
  useEffect(() => {
    onUnsaved(unsaved);
    return () => onUnsaved(false);
  }, [unsaved, onUnsaved]);

  const set = (change: Partial<CommandDraft>): void => setDraft((now) => ({ ...now, ...change }));
  // As it is typed in a message.
  const name = draft.name.trim().replace(/^\//, '');

  async function save(): Promise<void> {
    if (saving) return;
    const checked = checkCommandDraft({ ...draft, name });
    if ('problem' in checked) return setError(checked.problem);
    if (command === null && library.commands.some((one) => one.name === name)) return setError(`There is a command called ${name} already. Edit that one, or choose another name.`);
    setSaving(true);
    setError(null);
    try {
      onSaved(await api.library.saveCommand(checked, seen), name);
    } catch (err) {
      setError(errorText(err, "Couldn't save that. Try again."));
      // Nothing typed is lost: what is there now is shown, and only then may a save take its place.
      if (command !== null && err instanceof ApiError && err.status === 409) {
        const now = await read();
        const there = now?.commands.find((one) => one.name === name) ?? null;
        if (now && there?.version !== seen) {
          setSeen(there?.version ?? null);
          // The server never saves over a file that can't be used, so it has to be repaired or gone first.
          setOnDisk({ now: there, unusable: there === null && now.problems.some((one) => one.name === name || one.name === null) });
        }
      }
      setSaving(false);
    }
  }

  return (
    <form
      data-testid="command-form"
      aria-label={command ? `Edit /${command.name}` : 'Add a command'}
      className="space-y-3 rounded border border-[var(--border-strong)] p-3"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h4 className="font-medium break-words">{command ? `Edit /${command.name}` : 'Add a command'}</h4>
      {command === null && (
        <label className="block space-y-1">
          <span>Name</span>
          <input autoFocus autoCapitalize="none" autoCorrect="off" spellCheck={false} value={draft.name} onChange={(e) => set({ name: e.target.value })} placeholder="release" className={`${INPUT} font-mono`} />
        </label>
      )}
      {library.claudeNames.includes(name) && <p className="text-xs text-[var(--warn)]">{claudeToo(name)}</p>}
      <label className="block space-y-1">
        <span>Description</span>
        <input autoFocus={command !== null} maxLength={MAX_SKILL_DESCRIPTION} value={draft.description} onChange={(e) => set({ description: e.target.value })} placeholder="What it does, in one line" className={INPUT} />
      </label>
      <label className="block space-y-1">
        <span>Argument hint (optional)</span>
        <input maxLength={MAX_ARGUMENT_HINT} value={draft.argumentHint} onChange={(e) => set({ argumentHint: e.target.value })} placeholder="[version]" className={INPUT} />
      </label>
      <div className="space-y-1">
        <label className="block space-y-1">
          <span>Instructions</span>
          <textarea rows={10} value={draft.instructions} onChange={(e) => set({ instructions: e.target.value })} className={`${INPUT} resize-y font-mono text-xs`} />
        </label>
        <p className={HINT}>
          <span className="font-mono">$ARGUMENTS</span> is replaced by what you type after the name. Without it, that goes at the end.
        </p>
      </div>
      <details className="text-xs">
        <summary className="cursor-pointer text-[var(--text-muted)]">What is sent</summary>
        <div className="mt-2 space-y-2">
          <label className="block space-y-1">
            <span>Try it with</span>
            <input value={tryWith} onChange={(e) => setTryWith(e.target.value)} className={INPUT} />
          </label>
          <pre tabIndex={0} role="region" aria-label="What is sent" data-testid="command-preview" className={BOX}>
            {readableText(fillCommand({ ...draft, name: name || 'name', instructions: draft.instructions.trim(), level: 'machine' }, tryWith.trim()))}
          </pre>
        </div>
      </details>

      {error && (
        <p role="alert" className="text-xs text-[var(--danger)] [overflow-wrap:anywhere]">
          {error}
          {onDisk && ` Your text is still here. ${onDisk.now ? 'Save over what is there, or cancel.' : onDisk.unusable ? 'Repair or move that file first, then save.' : 'Save to put it back, or cancel.'}`}
        </p>
      )}
      {onDisk?.now && (
        <div className="space-y-1">
          <p className={HINT}>What is on disk now:</p>
          <pre tabIndex={0} role="region" aria-label="What is on disk now" className={BOX}>
            {readableText(`${onDisk.now.description}\n${onDisk.now.argumentHint === '' ? '' : `${onDisk.now.argumentHint}\n`}\n${onDisk.now.instructions}`)}
          </pre>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="submit" aria-disabled={saving || undefined} className="btn btn-primary px-2.5 py-1">
          {saving ? 'Saving…' : onDisk?.now ? 'Save over it' : 'Save'}
        </button>
        <button ref={cancel} type="button" onClick={() => (unsaved ? setAsking(true) : onClose())} className="btn px-2.5 py-1">
          Cancel
        </button>
      </div>
      {asking && (
        <ConfirmDialog
          title="Discard changes?"
          message="What you typed will be lost."
          confirmLabel="Discard"
          onCancel={() => {
            setAsking(false);
            cancel.current?.focus();
          }}
          onConfirm={async () => onClose()}
        />
      )}
    </form>
  );
}
