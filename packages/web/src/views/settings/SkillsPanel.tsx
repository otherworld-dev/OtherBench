import { useEffect, useId, useRef, useState, type JSX } from 'react';
import type { ImportableSkill, LibrarySkill, SkillCopyState, SkillImportPreview, SkillImportResult, SkillLeftOut, SkillLibraryView, SkillView } from '@otherbench/core/types/skill-library.js';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { LeftOutForClaude, SkillText } from '../../components/SkillText.js';
import { isDesktop, pickFolder } from '../../desktop/bridge.js';
import { ApiError, api } from '../../state/api.js';
import { useOtherBenchStore } from '../../state/store.js';
import { AllowedProjects } from './AllowedProjects.js';
import { OWN_SKILLS, SkillSwitch, useHasOwnSkills } from './SkillSwitch.js';

const HEADING = 'text-sm font-semibold';
const HINT = 'text-xs text-[var(--text-muted)]';
const INPUT = 'rounded border border-[var(--border)] bg-[var(--bg-raised)] px-2 py-1';
const SMALL = 'btn px-2 py-0.5 text-xs';

const errorText = (err: unknown, fallback: string): string => (err instanceof ApiError ? err.message : fallback);

const CLAUDE_WORDS: Record<SkillCopyState, string> = {
  copied: 'Claude uses this',
  'own-copy': 'Claude uses your own copy',
  'from-plugin': 'Claude has this from a plugin',
  edited: 'Claude uses a copy you changed',
  off: "Claude doesn't have this",
};

/** What Claude Code has of a skill, one line for each different answer; the folder is named only when there are several. */
export function claudeLines(claude: LibrarySkill['claude']): string[] {
  const line = ({ state, why }: LibrarySkill['claude'][number]): string => `${CLAUDE_WORDS[state]}.${why ? ` ${why}` : ''}`;
  const lines = [...new Set(claude.map(line))];
  return lines.length <= 1 ? lines : claude.map((one) => `${one.folder}: ${line(one)}`);
}

/** What an import leaves out and why, in a sentence, or null when it is nothing. */
export function leftOutText(leftOut: readonly SkillLeftOut[]): string | null {
  if (leftOut.length === 0) return null;
  const why: Record<SkillLeftOut['why'], string> = {
    secret: 'may hold secrets',
    git: "git's own records",
    node_modules: 'packages that can be installed again',
    marker: "OtherBench's own mark on a copy",
  };
  const groups = (Object.keys(why) as SkillLeftOut['why'][]).flatMap((key) => {
    const paths = leftOut.filter((one) => one.why === key).map((one) => one.path);
    const more = paths.length - 5;
    return paths.length === 0 ? [] : [`${paths.slice(0, 5).join(', ')}${more > 0 ? ` and ${more} more` : ''} (${why[key]})`];
  });
  return `${leftOut.length} left out: ${groups.join('; ')}.`;
}

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Settings > Skills: the instructions every AI on this machine may load. */
export function SkillsPanel(): JSX.Element {
  const [library, setLibrary] = useState<SkillLibraryView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  /** The import that is open: from a folder still to be named, or an update's. */
  const [importing, setImporting] = useState<{ from: string; version: string | null; name: string | null } | null>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const updateButtons = useRef(new Map<string, HTMLButtonElement>());
  /** Where the focus goes once an import has closed: the row of this name, or null for the Import button, which is back only then. */
  const focusNext = useRef<{ row: string | null } | null>(null);
  useEffect(() => {
    if (importing !== null || focusNext.current === null) return;
    const { row } = focusNext.current;
    focusNext.current = null;
    ((row === null ? undefined : updateButtons.current.get(row)) ?? importButton.current)?.focus();
  }, [importing]);
  const profiles = useOtherBenchStore((s) => s.profiles);
  const live = profiles.filter((p) => p.archivedAt === null);
  const [chosen, setChosen] = useState<string | null>(null);
  const profile = live.find((p) => p.id === chosen) ?? live.find((p) => p.isDefault) ?? live[0] ?? null;
  const own = useHasOwnSkills(profile);

  useEffect(() => {
    let gone = false;
    api.library
      .skills()
      .then(async (first) => {
        if (gone) return;
        setLibrary(first);
        if (!first.canChange) return;
        // What Claude Code has may have changed since OtherBench last looked, such as a plugin.
        const checked = await api.library.check().catch(() => null);
        if (!gone && checked) setLibrary(checked);
      })
      .catch((err: unknown) => {
        console.error('[otherbench-web] failed to load the skills:', err);
        if (!gone) setError(errorText(err, "Couldn't load the skills."));
      });
    return () => {
      gone = true;
    };
  }, []);

  async function reload(message: string): Promise<void> {
    setSaid(message);
    try {
      setLibrary(await api.library.skills());
      setError(null);
    } catch (err) {
      setError(errorText(err, "Couldn't load the skills."));
    }
  }

  /** A change to a skill was refused: looks again, and gives the skill as it is now; null when it is gone, which is then said here. */
  async function lookAgain(name: string, why: string): Promise<LibrarySkill | null> {
    const now = await api.library.skills();
    setLibrary(now);
    const there = now.skills.find((skill) => skill.name === name) ?? null;
    if (there === null) {
      setSaid(null);
      setError(why);
      importButton.current?.focus();
    }
    return there;
  }

  function closeImport(row: string | null): void {
    focusNext.current = { row };
    setImporting(null);
  }

  return (
    <section className="max-w-3xl space-y-6 text-sm">
      <div className="space-y-2">
        <h3 className={HEADING}>Skills</h3>
        <p className={HINT}>
          A skill is a set of instructions an AI loads when a task needs it. The ones here are on this computer and can be used by every AI in OtherBench. A project can have
          its own as well, in <span className="font-mono">.agents/skills</span>: open a chat in that project to allow them.
        </p>
      </div>

      {error && (
        <p data-testid="skills-error" role="alert" className="text-xs text-[var(--danger)]">
          {error}
        </p>
      )}
      <p role="status" data-testid="skills-said" className={`text-xs text-[var(--text-muted)] [overflow-wrap:anywhere] ${said ? '' : 'sr-only'}`}>
        {said}
      </p>

      {library && (
        <>
          {!library.canChange ? (
            <p className={HINT}>Skills can be changed only in the OtherBench desktop app.</p>
          ) : importing ? (
            <ImportSkills
              key={`${importing.version ?? ''} ${importing.from}`}
              from={importing.from}
              version={importing.version}
              replacedFolder={library.replacedFolder}
              onClose={() => closeImport(importing.name)}
              onDone={(result) => {
                // An updated row has no Update button any more.
                closeImport(null);
                void reload(importedText(result));
              }}
            />
          ) : (
            <button ref={importButton} type="button" onClick={() => setImporting({ from: '', version: null, name: null })} className="btn btn-primary px-2.5 py-1">
              Import from a folder
            </button>
          )}

          {library.problems.length > 0 && (
            <ul data-testid="skills-problems" className="space-y-1 text-xs text-[var(--warn)]">
              {library.problems.map((p) => (
                <li key={`${p.folder} ${p.problem}`} className="[overflow-wrap:anywhere]">
                  <span className="font-mono">{p.folder}</span>: {p.problem}
                </li>
              ))}
            </ul>
          )}

          {library.skills.length === 0 ? (
            library.problems.length === 0 && <p className="text-[var(--text-faint)]">There are no skills yet.</p>
          ) : (
            <div className="space-y-3">
              {profile && (
                <div className="space-y-1">
                  <label className="flex flex-wrap items-center gap-2">
                    Switch skills on or off for
                    <select aria-label="Profile" value={profile.id} onChange={(e) => setChosen(e.target.value)} className={`${INPUT} max-w-full`}>
                      {live.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {own && <p className={HINT}>{OWN_SKILLS}</p>}
                </div>
              )}
              <ul data-testid="skills-list" className="space-y-2">
                {library.skills.map((skill) => (
                  <SkillRow
                    key={skill.name}
                    skill={skill}
                    canChange={library.canChange}
                    profileId={profile && !own ? profile.id : null}
                    replacedFolder={library.replacedFolder}
                    onLibrary={(next, message) => {
                      setLibrary(next);
                      setSaid(message);
                    }}
                    lookAgain={(why) => lookAgain(skill.name, why)}
                    onRemoved={(message) => {
                      void reload(message);
                      importButton.current?.focus();
                    }}
                    onUpdate={() => skill.newer && setImporting({ from: skill.newer.from, version: skill.newer.version, name: skill.name })}
                    updateButton={(button) => {
                      if (button) updateButtons.current.set(skill.name, button);
                      else updateButtons.current.delete(skill.name);
                    }}
                  />
                ))}
              </ul>
            </div>
          )}
          <AllowedProjects kind="skills" canChange={library.canChange} />
        </>
      )}
      {!library && !error && <p className="text-[var(--text-faint)]">Loading…</p>}
    </section>
  );
}

interface SkillRowProps {
  skill: LibrarySkill;
  /** False: no button that changes it. */
  canChange: boolean;
  /** The profile its switch is for, or null for no switch. */
  profileId: string | null;
  replacedFolder: string;
  onLibrary: (library: SkillLibraryView, message: string) => void;
  /** After a refusal: the skill as it is now, or null when it is gone. */
  lookAgain: (why: string) => Promise<LibrarySkill | null>;
  onRemoved: (message: string) => void;
  onUpdate: () => void;
  updateButton: (button: HTMLButtonElement | null) => void;
}

/** Claude has the user's own copy, which the library's may take the place of. */
const isTheirs = ({ state }: LibrarySkill['claude'][number]): boolean => state === 'own-copy' || state === 'edited';

function SkillRow({ skill, canChange, profileId, replacedFolder, onLibrary, lookAgain, onRemoved, onUpdate, updateButton }: SkillRowProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<SkillView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<'remove' | 'copy' | null>(null);
  const id = useId();
  const theirs = skill.claude.filter(isTheirs);
  const name = <span className="min-w-0 font-medium break-words">{skill.name}</span>;

  // Read when it is opened, and again when the skill changes under it.
  useEffect(() => {
    if (!open) return;
    let gone = false;
    api.library.view(skill.name).then(
      (now) => {
        if (gone) return;
        setView(now);
        setError(null);
      },
      (err: unknown) => {
        if (gone) return;
        setView(null);
        setError(errorText(err, "Couldn't read that skill."));
      }
    );
    return () => {
      gone = true;
    };
  }, [open, skill.name, skill.hash]);

  /** The list may be out of date. The question stays, with the reason, while what it asks about is still there. */
  async function refused(err: unknown): Promise<never> {
    const now = err instanceof ApiError ? await lookAgain(err.message).catch(() => null) : null;
    if (now && asking === 'copy' && !now.claude.some(isTheirs)) {
      setAsking(null);
      setError(errorText(err, ''));
    }
    throw err;
  }

  function toggle(): void {
    setOpen(!open);
    setView(null);
    setError(null);
  }

  return (
    <li data-testid={`skill-${skill.name}`} className="space-y-2 rounded-sm border border-[var(--border)] p-3">
      <div className="space-y-1">
        <h4>
          {profileId ? (
            <SkillSwitch key={profileId} name={skill.name} profileId={profileId}>
              {name}
            </SkillSwitch>
          ) : (
            name
          )}
        </h4>
        <p className="line-clamp-3 break-words text-[var(--text-muted)]" title={skill.description}>
          {skill.description}
        </p>
        <p className={`${HINT} break-words`}>
          This computer · {skill.licence ? `Licence: ${skill.licence}` : 'No licence found'}
          {skill.imported?.edited && ' · Changed since it was imported'}
        </p>
        {claudeLines(skill.claude).map((line) => (
          <p key={line} className={`${HINT} [overflow-wrap:anywhere]`}>
            {line}
          </p>
        ))}
        <LeftOutForClaude names={skill.leftOutForClaude} />
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" aria-expanded={open} aria-controls={open ? id : undefined} aria-label={`${open ? 'Hide' : 'View'} ${skill.name}`} onClick={toggle} className={SMALL}>
          {open ? 'Hide' : 'View'}
        </button>
        {canChange && skill.newer && (
          <button ref={updateButton} type="button" aria-label={`Update ${skill.name} to ${skill.newer.version}`} onClick={onUpdate} className={SMALL}>
            Update to {skill.newer.version}
          </button>
        )}
        {canChange && theirs.length > 0 && (
          <button type="button" aria-label={`Use the library's copy of ${skill.name}`} onClick={() => setAsking('copy')} className={SMALL}>
            Use the library&rsquo;s copy
          </button>
        )}
        {canChange && (
          <button type="button" aria-label={`Remove ${skill.name}`} onClick={() => setAsking('remove')} className={SMALL}>
            Remove
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-xs text-[var(--danger)]">
          {error}
        </p>
      )}
      {open && view && (
        <div id={id}>
          <SkillText skill={view} />
        </div>
      )}
      {asking === 'remove' && (
        <ConfirmDialog
          title={`Remove ${skill.name}?`}
          message={`No AI is offered it any more, and OtherBench's copy for Claude goes too. The skill itself is kept in ${replacedFolder}, in case you want it back.`}
          confirmLabel="Remove"
          onCancel={() => setAsking(null)}
          onConfirm={async () => {
            const { to } = await api.library.remove(skill.name).catch(refused);
            setAsking(null);
            onRemoved(`Removed ${skill.name}. It is now in ${to}`);
          }}
        />
      )}
      {asking === 'copy' && (
        <ConfirmDialog
          title={`Use the library's copy of ${skill.name} in Claude?`}
          message={`Claude's own folder, ${theirs.map((one) => one.folder).join(' and ')}, gets the library's copy. The one there now goes to ${replacedFolder}.`}
          confirmLabel="Use the library's copy"
          onCancel={() => setAsking(null)}
          onConfirm={async () => {
            const next = await api.library.useLibraryCopy(skill.name).catch(refused);
            setAsking(null);
            onLibrary(next, `Claude now uses the library's ${skill.name}. The old one is in ${replacedFolder}`);
          }}
        />
      )}
    </li>
  );
}

function importedText(result: SkillImportResult): string {
  return [
    ...(result.imported.length > 0 ? [`Imported ${result.imported.join(', ')}.`] : []),
    ...result.replaced.map((one) => `The old ${one.name} is now in ${one.to}`),
    ...result.failed.map((one) => `${one.name} wasn't imported: ${one.problem}`),
  ].join(' ');
}

interface ImportSkillsProps {
  /** The folder to look in at once, for an update; '' to ask. */
  from: string;
  /** The version an update is to; null for an import. */
  version: string | null;
  replacedFolder: string;
  onClose: () => void;
  onDone: (result: SkillImportResult) => void;
}

/** Looks in a folder and shows every skill as it would be imported. Exactly what was shown is what goes in. */
function ImportSkills({ from, version, replacedFolder, onClose, onDone }: ImportSkillsProps): JSX.Element {
  const [folder, setFolder] = useState(from);
  const [preview, setPreview] = useState<SkillImportPreview | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<'looking' | 'importing' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  /** The last look: an earlier one that ends after it is dropped. */
  const looks = useRef(0);

  async function look(at: string): Promise<void> {
    const mine = ++looks.current;
    setBusy('looking');
    setError(null);
    setPreview(null);
    try {
      const next = await api.library.preview(at.trim());
      if (mine !== looks.current) return;
      setPreview(next);
      // One already in the library is only replaced when the user ticks it, but for an update, which they just asked for.
      setPicked(new Set(next.skills.filter((skill) => !skill.tied && (version !== null || !skill.exists)).map((skill) => skill.name)));
    } catch (err) {
      if (mine === looks.current) setError(errorText(err, "Couldn't read that folder. Try again."));
    } finally {
      if (mine === looks.current) setBusy(null);
    }
  }

  // An update's folder is known, so it is looked in at once.
  const started = useRef(false);
  useEffect(() => {
    if (version !== null) heading.current?.focus();
    if (version === null || started.current) return;
    started.current = true;
    void look(from);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, as it opens; the panel gives another folder a new key.
  }, []);

  const chosen = preview?.skills.filter((skill) => picked.has(skill.name) && !skill.tied) ?? [];
  const replacing = chosen.filter((skill) => skill.existing !== null && skill.existing.is !== 'same');

  async function run(): Promise<void> {
    if (!preview) return;
    onDone(
      await api.library.import(
        preview.folder,
        chosen.map(({ name, hash, existing }) => ({ name, hash, ...(existing ? { replace: existing.version } : {}) }))
      )
    );
  }
  /** A refusal closes the question, as what it asked about isn't so any more; anything else is for its own error line. */
  async function replace(): Promise<void> {
    try {
      await run();
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      setAsking(false);
      setError(err.message);
      heading.current?.focus();
    }
  }
  async function start(): Promise<void> {
    if (busy || chosen.length === 0) return;
    if (replacing.length > 0) return setAsking(true);
    setBusy('importing');
    setError(null);
    try {
      await run();
    } catch (err) {
      setError(errorText(err, "Couldn't import that. Try again."));
      setBusy(null);
    }
  }

  return (
    <div data-testid="skills-import" className="space-y-3 rounded border border-[var(--border-strong)] p-3">
      <h4 ref={heading} tabIndex={-1} className="font-medium outline-none">
        {version === null ? 'Import from a folder' : `Update to ${version}`}
      </h4>
      <p>A skill is instructions your AIs will follow. Import only what you trust.</p>
      {version === null ? (
        <form
          className="space-y-1"
          onSubmit={(e) => {
            e.preventDefault();
            void look(folder);
          }}
        >
          <label className="flex flex-col gap-1">
            Folder
            <input
              autoFocus
              value={folder}
              placeholder="The full path of a skill's folder, or of one that holds skills"
              onChange={(e) => {
                setFolder(e.target.value);
                looks.current++;
                setBusy(null);
                setPreview(null);
              }}
              className={`${INPUT} w-full font-mono text-xs`}
            />
          </label>
          <div className="flex flex-wrap gap-2 pt-1">
            {isDesktop() && (
              <button
                type="button"
                className="btn px-2.5 py-1"
                onClick={() =>
                  void pickFolder('Choose a skill, or a folder of skills').then((chosenFolder) => {
                    if (!chosenFolder) return;
                    setFolder(chosenFolder);
                    void look(chosenFolder);
                  })
                }
              >
                Choose folder&hellip;
              </button>
            )}
            <button type="submit" disabled={busy !== null || folder.trim() === ''} className="btn px-2.5 py-1">
              {busy === 'looking' ? 'Looking…' : 'Look in this folder'}
            </button>
            {!preview && (
              <button type="button" onClick={onClose} className="btn px-2.5 py-1">
                Cancel
              </button>
            )}
          </div>
        </form>
      ) : (
        <p className={`${HINT} font-mono [overflow-wrap:anywhere]`}>{from}</p>
      )}

      {error && (
        <p role="alert" data-testid="skills-import-error" className="text-xs text-[var(--danger)]">
          {error}
          {(preview || version !== null) && (
            <>
              {' '}
              <button
                type="button"
                className="underline"
                onClick={() => {
                  heading.current?.focus();
                  void look(version === null ? folder : from);
                }}
              >
                Look again
              </button>
            </>
          )}
        </p>
      )}
      {version !== null && busy === 'looking' && <p className={HINT}>Looking…</p>}

      {preview && (
        <>
          {preview.problems.length > 0 && (
            <ul className="space-y-1 text-xs text-[var(--warn)]">
              {preview.problems.map((problem) => (
                <li key={problem} className="[overflow-wrap:anywhere]">
                  {problem}
                </li>
              ))}
            </ul>
          )}
          {preview.skills.length > 0 && (
            <ul className="space-y-2">
              {preview.skills.map((skill) => (
                <ImportRow
                  key={skill.name}
                  skill={skill}
                  picked={picked.has(skill.name) && !skill.tied}
                  onPick={(on) =>
                    setPicked((before) => {
                      const next = new Set(before);
                      if (on) next.add(skill.name);
                      else next.delete(skill.name);
                      return next;
                    })
                  }
                />
              ))}
            </ul>
          )}
        </>
      )}
      {(preview || version !== null) && (
        <div className="flex flex-wrap gap-2">
          {preview && preview.skills.length > 0 && (
            <button type="button" disabled={busy !== null || chosen.length === 0} onClick={() => void start()} className="btn btn-primary px-2.5 py-1">
              {busy === 'importing' ? 'Importing…' : version !== null ? 'Update' : `Import ${chosen.length} ${chosen.length === 1 ? 'skill' : 'skills'}`}
            </button>
          )}
          <button type="button" onClick={onClose} className="btn px-2.5 py-1">
            Cancel
          </button>
        </div>
      )}
      {asking && (
        <ConfirmDialog
          title={`Replace ${replacing.map((skill) => skill.name).join(', ')} in the library?`}
          message={`${editedText(replacing)}What is there now goes to ${replacedFolder}.`}
          confirmLabel="Replace"
          onCancel={() => setAsking(false)}
          onConfirm={replace}
        />
      )}
    </div>
  );
}

function editedText(replacing: ImportableSkill[]): string {
  const edited = replacing.filter((skill) => skill.existing?.is === 'edited').map((skill) => skill.name);
  return edited.length === 0 ? '' : `You have changed ${edited.join(', ')} since importing ${edited.length === 1 ? 'it' : 'them'}. `;
}

const EXISTING: Record<NonNullable<ImportableSkill['existing']>['is'], string> = {
  same: 'The library has exactly this already.',
  'as-imported': 'The library has another version, as it was imported.',
  edited: 'The library has one that you have changed since importing it.',
  'not-imported': "The library has another of that name, which wasn't imported.",
};

function ImportRow({ skill, picked, onPick }: { skill: ImportableSkill; picked: boolean; onPick: (on: boolean) => void }): JSX.Element {
  const [open, setOpen] = useState(false);
  const id = useId();
  const leftOut = leftOutText(skill.leftOut);
  return (
    <li data-testid={`import-skill-${skill.name}`} className="space-y-2 rounded-sm border border-[var(--border)] p-3">
      <label className="flex items-start gap-2">
        <input type="checkbox" aria-label={`Import ${skill.name}`} checked={picked} disabled={skill.tied} onChange={(e) => onPick(e.target.checked)} className="mt-1 shrink-0" />
        <span className="min-w-0 font-medium break-words">{skill.name}</span>
      </label>
      <p className="line-clamp-3 break-words text-[var(--text-muted)]" title={skill.description}>
        {skill.description}
      </p>
      <p className={`${HINT} break-words`}>
        {skill.license ? `Licence: ${skill.license}` : 'No licence found'} · {skill.files} {skill.files === 1 ? 'file' : 'files'}, {sizeText(skill.bytes)}
      </p>
      {skill.tied && <p className="text-xs text-[var(--warn)]">Its licence only allows its use with Anthropic&rsquo;s services, so it can&rsquo;t be imported.</p>}
      {skill.existing && !skill.tied && <p className="text-xs text-[var(--warn)]">{EXISTING[skill.existing.is]}</p>}
      {leftOut && <p className={`${HINT} [overflow-wrap:anywhere]`}>{leftOut}</p>}
      <LeftOutForClaude names={skill.leftOutForClaude} />
      <button type="button" aria-expanded={open} aria-controls={open ? id : undefined} aria-label={`${open ? 'Hide' : 'View'} ${skill.name}`} onClick={() => setOpen(!open)} className={SMALL}>
        {open ? 'Hide' : 'View'}
      </button>
      {open && (
        <div id={id}>
          <SkillText skill={skill} />
        </div>
      )}
    </li>
  );
}
