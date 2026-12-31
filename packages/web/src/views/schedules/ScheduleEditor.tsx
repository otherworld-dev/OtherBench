import { useEffect, useId, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import { MAX_SCHEDULE_ATTACHMENTS, SCHEDULE_NAME_MAX, SCHEDULE_PROMPT_MAX, unattendedWarnings, type ScheduleTarget } from '@otherbench/core/domain/schedule.js';
import { projectDisplayNameById } from '@otherbench/core/domain/projects.js';
import type { PublicScheduleAttachment, ScheduleView } from '@otherbench/core/ports/store.js';
import { MAX_ATTACHMENT_BYTES } from '../../components/composerAttachments.js';
import { api } from '../../state/api.js';
import { useOtherBenchStore } from '../../state/store.js';
import {
  CADENCE_OPTIONS,
  NO_TIME_LIMIT,
  WEEKDAYS_MONDAY_FIRST,
  createBody,
  defaultProfileFor,
  draftFromSchedule,
  draftProblem,
  emptyDraft,
  patchBody,
  previewRuns,
  targetHasFolder,
  timeLimitOptions,
  timeZoneOptions,
  type ScheduleDraft,
} from './draft.js';
import { engineTraits } from '@otherbench/core/domain/engine-traits.js';

interface ScheduleEditorProps {
  /** Editing this schedule; absent makes a new one. */
  schedule?: ScheduleView;
  /** A new schedule's fixed target, when opened from a chat's or a project's menu. */
  prefill?: ScheduleTarget;
  /**
   * The paired machine the schedule is on, when it isn't this one (it lets this machine manage its schedules): saved
   * there, in its zone, and only its chats offered as a target, since a schedule runs on the machine that holds it.
   */
  machine?: ScheduleMachine;
  onSaved(view: ScheduleView): void;
  onCancel(): void;
}

/** A paired machine a schedule is made or edited on: its node id, its name and the zone it makes schedules in, if it said. */
export interface ScheduleMachine {
  nodeId: string;
  name: string;
  timezone: string | null;
}

const FOCUSABLE = 'input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled])';

/** A file picked in the editor, sent once Save has the schedule to send it to. */
interface PendingFile {
  key: number;
  file: File;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const FIELD ='w-full rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1';

/**
 * New or Edit schedule (spec 2026-10-12-scheduled-tasks-design §5). Esc or
 * Cancel closes it unsaved. Files picked under Files are only sent on Save,
 * after the schedule itself is made or changed, since they need its id: a
 * file taken off is deleted, then each new one uploaded. If one of those
 * fails the schedule is already saved, so the editor stays open on it (as
 * Edit schedule) with what is left still listed, and Save tries that again.
 * With `machine`, the schedule is a paired machine's, saved there: it has no
 * Files (the peer listener takes no uploads), and a new one starts in that
 * machine's zone.
 */
export function ScheduleEditor({ schedule, prefill, machine, onSaved, onCancel }: ScheduleEditorProps): JSX.Element {
  const chats = useOtherBenchStore((s) => s.chats);
  const projects = useOtherBenchStore((s) => s.projects);
  const profiles = useOtherBenchStore((s) => s.profiles);
  const connections = useOtherBenchStore((s) => s.connections);
  const [initial, setInitial] = useState<ScheduleDraft>(() =>
    schedule ? draftFromSchedule(schedule) : emptyDraft(prefill ?? null, defaultProfileFor(prefill ?? null, chats, projects, profiles), machine?.timezone ?? undefined)
  );
  // The schedule as saved so far: the one being edited, or the new one once Save has made it.
  const [saved, setSaved] = useState<ScheduleView | null>(schedule ?? null);
  // Its files still on it, those taken off (deleted on Save), and those picked but not sent yet.
  const [kept, setKept] = useState<PublicScheduleAttachment[]>(schedule?.attachments ?? []);
  const [removed, setRemoved] = useState<PublicScheduleAttachment[]>([]);
  const [pending, setPending] = useState<PendingFile[]>([]);
  const nextKey = useRef(0);
  const [draft, setDraft] = useState<ScheduleDraft>(initial);
  // The preview's "now": taken with each edit, as the runs it lists are worked out again then.
  const [editedAt, setEditedAt] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const id = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement;
    nameRef.current?.focus();
    // Hand focus back to whatever opened the editor (if it is still on the page).
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);

  const set = <K extends keyof ScheduleDraft>(key: K, value: ScheduleDraft[K]): void => {
    setDraft((d) => ({ ...d, [key]: value }));
    setEditedAt(Date.now());
  };
  // Every time the editor shows, the preview's included, is in the zone chosen under Time zone.
  const timezone = draft.timezone;
  // The target is immutable once made (patchBody ignores it), so it is read-only when editing or opened with a prefill.
  const targetFixed = saved !== null || prefill !== undefined;
  const profile = profiles.find((p) => p.id === draft.profileId);
  const connection = profile ? connections.find((c) => c.id === profile.connectionId) : undefined;
  // Offered only for a profile that has it. A tick left over from another profile is kept, and ignored by the run.
  const offersAuto = !!connection && engineTraits(connection).offersAuto;
  const warnings = profile && connection ? unattendedWarnings(profile.toolPolicy, connection.kind, targetHasFolder(draft, chats, projects), draft.autoMode) : [];
  const preview = previewRuns(draft, timezone, editedAt);
  const profileChoices = profiles.filter((p) => p.archivedAt === null || p.id === draft.profileId);
  const chatChoices = chats.filter((c) => c.archivedAt === null && (machine === undefined || c.runsOn === machine.nodeId)).sort((a, b) => b.createdAt - a.createdAt);
  const targetText =
    draft.targetKind === 'chat'
      ? `Chat: ${chats.find((c) => c.id === draft.chatId)?.title ?? saved?.targetName ?? ''}`
      : `New chat each run in ${projectDisplayNameById(projects, draft.projectId) ?? saved?.targetName ?? ''}`;

  /** Adds picked files, up to the schedule's limit, refusing any over the per-file cap as the composer does. */
  function addFiles(list: FileList | null): void {
    const files = [...(list ?? [])];
    const room = MAX_SCHEDULE_ATTACHMENTS - kept.length - pending.length;
    const tooBig = files.find((f) => f.size > MAX_ATTACHMENT_BYTES);
    const fitting = files.filter((f) => f.size <= MAX_ATTACHMENT_BYTES).slice(0, Math.max(room, 0));
    if (tooBig) setError(`"${tooBig.name}" is over 25MB, the most a file can be.`);
    else if (files.length > room) setError(`A schedule can carry at most ${MAX_SCHEDULE_ATTACHMENTS} files.`);
    else setError(null);
    if (fitting.length > 0) setPending((p) => [...p, ...fitting.map((file) => ({ key: nextKey.current++, file }))]);
  }

  async function save(): Promise<void> {
    const problem = draftProblem(draft);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError(null);
    let view: ScheduleView;
    try {
      if (machine) {
        const there = api.peers.machineSchedules;
        view = saved ? await there.patch(machine.nodeId, saved.id, patchBody(initial, draft)) : await there.create(machine.nodeId, createBody(draft));
      } else {
        view = saved ? await api.schedules.patch(saved.id, patchBody(initial, draft)) : await api.schedules.create(createBody(draft));
      }
    } catch (err) {
      setError(errorText(err));
      setSaving(false);
      return;
    }
    // Saved: from here a Save edits it, and what was just sent is its starting point.
    setSaved(view);
    setInitial(draft);
    let files = kept;
    for (const a of removed) {
      try {
        await api.schedules.deleteAttachment(view.id, a.id);
        setRemoved((r) => r.filter((x) => x.id !== a.id));
      } catch (err) {
        setError(`The schedule was saved, but "${a.filename}" couldn't be taken off: ${errorText(err)}`);
        setSaving(false);
        return;
      }
    }
    for (const p of pending) {
      try {
        files = [...files, await api.schedules.uploadAttachment(view.id, p.file)];
        setKept(files);
        setPending((list) => list.filter((x) => x.key !== p.key));
      } catch (err) {
        setError(`The schedule was saved, but "${p.file.name}" couldn't be attached: ${errorText(err)}`);
        setSaving(false);
        return;
      }
    }
    setSaving(false);
    onSaved({ ...view, attachments: files });
  }

  /** Esc and Cancel: unsaved, unless a Save already made or changed the schedule, which the list then shows. */
  function close(): void {
    if (saved !== null && saved !== schedule) onSaved({ ...saved, attachments: kept });
    else onCancel();
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (!saving) close();
    } else if (e.key === 'Tab') {
      // Tab wraps between the first and last control so focus never leaves the dialog.
      const controls = [...(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      const inside = active instanceof Node && dialogRef.current?.contains(active) === true;
      if (e.shiftKey && (!inside || active === first)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (!inside || active === last)) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-[#1e2124]/40"
      onKeyDown={onKeyDown}
      onMouseDown={(e) => {
        // A press on the backdrop or on text must not move focus to <body>, or Esc/Tab stop reaching us.
        if (!(e.target instanceof Element && e.target.closest('input, textarea, select, button, label'))) e.preventDefault();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        className="max-h-[90vh] w-[32rem] max-w-[95vw] space-y-3 overflow-y-auto rounded border border-[var(--border)] bg-[var(--bg-raised)] p-4 text-sm shadow-lg"
      >
        <h2 id={`${id}-title`} className="text-base font-semibold">
          {saved ? 'Edit schedule' : 'New schedule'}
          {machine && ` on ${machine.name}`}
        </h2>
        {machine && (
          <p className="text-xs text-[var(--text-muted)]">
            It runs on {machine.name}, with nobody there to approve anything, using {machine.name}&rsquo;s own tools and grants.
          </p>
        )}

        <div>
          <label htmlFor={`${id}-name`} className="block font-medium">
            Name
          </label>
          <input id={`${id}-name`} ref={nameRef} value={draft.name} maxLength={SCHEDULE_NAME_MAX} onChange={(e) => set('name', e.target.value)} className={FIELD} />
        </div>

        <div>
          <label htmlFor={`${id}-profile`} className="block font-medium">
            Profile
          </label>
          <select id={`${id}-profile`} value={draft.profileId} onChange={(e) => set('profileId', e.target.value)} className={FIELD}>
            <option value="">Choose a profile…</option>
            {profileChoices.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {offersAuto && (
            <div className="mt-2">
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={draft.autoMode} onChange={(e) => set('autoMode', e.target.checked)} aria-describedby={`${id}-auto-help`} />
                Use auto mode
              </label>
              <p id={`${id}-auto-help`} className="text-xs text-[var(--text-muted)]">
                {connection?.kind === 'codex'
                  ? "Whatever Codex may do in its own sandbox goes ahead without your approval, instead of being refused. So do OtherBench's own file, note and past-chat tools. Nobody checks what it does there, so only use it for "
                  : "Claude Code's classifier decides the tool calls that would need your approval, instead of them being refused. Nobody checks what it allows, so only use it for "}
                work you'd let run on its own, and keep in mind that text the run reads (an issue, a web page) can try to steer it.
              </p>
            </div>
          )}
          {warnings.length > 0 && (
            <div data-testid="schedule-warnings" className="mt-1 text-[var(--warn)]">
              <p>Nobody approves anything during a scheduled run:</p>
              <ul className="list-disc pl-5">
                {warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <div>
          <label htmlFor={`${id}-prompt`} className="block font-medium">
            Prompt
          </label>
          <textarea id={`${id}-prompt`} rows={6} value={draft.prompt} onChange={(e) => set('prompt', e.target.value)} className={FIELD} />
          <p className="text-right text-xs text-[var(--text-muted)]">
            {draft.prompt.length.toLocaleString('en-US')} / {SCHEDULE_PROMPT_MAX.toLocaleString('en-US')}
          </p>
        </div>

        {!machine && (
          <div>
            <p className="font-medium">Files</p>
            {(kept.length > 0 || pending.length > 0) && (
              <ul data-testid="schedule-files" className="my-1 flex flex-wrap gap-1">
                {kept.map((a) => (
                  <li key={a.id} className="flex items-center gap-1 rounded border border-[var(--border)] px-1.5 py-0.5">
                    <span className="max-w-[14rem] truncate">{a.filename}</span>
                    <button
                      type="button"
                      aria-label={`Remove ${a.filename}`}
                      onClick={() => {
                        setKept((k) => k.filter((x) => x.id !== a.id));
                        setRemoved((r) => [...r, a]);
                      }}
                      className="text-[var(--text-muted)]"
                    >
                      ×
                    </button>
                  </li>
                ))}
                {pending.map((p) => (
                  <li key={`new-${p.key}`} className="flex items-center gap-1 rounded border border-dashed border-[var(--border)] px-1.5 py-0.5">
                    <span className="max-w-[14rem] truncate">{p.file.name}</span>
                    <button type="button" aria-label={`Remove ${p.file.name}`} onClick={() => setPending((list) => list.filter((x) => x.key !== p.key))} className="text-[var(--text-muted)]">
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <label className="btn inline-block cursor-pointer px-2.5 py-1">
              <input
                type="file"
                multiple
                aria-label="Attach files"
                aria-describedby={`${id}-files-help`}
                className="sr-only"
                onChange={(e) => {
                  addFiles(e.target.files);
                  // So the same file can be picked again after it is taken off.
                  e.target.value = '';
                }}
              />
              Attach files…
            </label>
            <p id={`${id}-files-help`} className="text-xs text-[var(--text-muted)]">
              Sent with the prompt on every run: up to {MAX_SCHEDULE_ATTACHMENTS} files, 25MB each.
            </p>
          </div>
        )}

        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label htmlFor={`${id}-cadence`} className="block font-medium">
              Repeats
            </label>
            <select id={`${id}-cadence`} value={draft.cadence} onChange={(e) => set('cadence', e.target.value as ScheduleDraft['cadence'])} className={FIELD}>
              {CADENCE_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
          {draft.cadence === 'hourly' && (
            <div>
              <label htmlFor={`${id}-every`} className="block font-medium">
                Every (hours)
              </label>
              <input id={`${id}-every`} type="number" min={1} max={23} value={draft.everyHours} onChange={(e) => set('everyHours', e.target.value)} className={`${FIELD} w-20`} />
            </div>
          )}
          {draft.cadence !== 'cron' && (
            <div>
              <label htmlFor={`${id}-time`} className="block font-medium">
                {draft.cadence === 'hourly' ? 'From' : 'Time'}
              </label>
              <div className="flex items-center gap-1">
                <input id={`${id}-time`} type="time" value={draft.time} onChange={(e) => set('time', e.target.value)} className={FIELD} />
                <span className="text-[var(--text-muted)]">({timezone})</span>
              </div>
            </div>
          )}
        </div>

        {draft.cadence === 'hourly' && <p className="text-xs text-[var(--text-muted)]">Runs at that time, then every few hours until midnight, starting again from that time each day.</p>}

        {(draft.cadence === 'weekly' || draft.cadence === 'hourly') && (
          <fieldset className="flex flex-wrap gap-3">
            <legend className="sr-only">Days</legend>
            {WEEKDAYS_MONDAY_FIRST.map(({ day, label }) => {
              const key = draft.cadence === 'weekly' ? 'weekdays' : 'hourlyWeekdays';
              const days = draft[key];
              return (
                <label key={day} className="flex items-center gap-1">
                  <input type="checkbox" checked={days.includes(day)} onChange={(e) => set(key, e.target.checked ? [...days, day] : days.filter((d) => d !== day))} />
                  {label}
                </label>
              );
            })}
          </fieldset>
        )}

        {draft.cadence === 'cron' && (
          <div>
            <label htmlFor={`${id}-cron`} className="block font-medium">
              Cron rule
            </label>
            <input
              id={`${id}-cron`}
              value={draft.cron}
              spellCheck={false}
              onChange={(e) => set('cron', e.target.value)}
              aria-describedby={`${id}-cron-help`}
              className={`${FIELD} font-mono`}
            />
            <p id={`${id}-cron-help`} className="text-xs text-[var(--text-muted)]">
              Minute, hour, day of month, month and day of week, in {timezone}. For example 0 9 * * 1-5 is 09:00 on weekdays. L is the month's last day, 15W the weekday nearest the 15th, 5L the last Friday and 5#3 the third.
            </p>
          </div>
        )}

        {draft.cadence === 'monthly' && (
          <div>
            <label htmlFor={`${id}-day`} className="block font-medium">
              Day of month
            </label>
            <input id={`${id}-day`} type="number" min={1} max={31} value={draft.monthDay} onChange={(e) => set('monthDay', e.target.value)} className={`${FIELD} w-24`} />
            <p className="text-xs text-[var(--text-muted)]">In shorter months, runs on the last day.</p>
          </div>
        )}

        <div>
          <label htmlFor={`${id}-zone`} className="block font-medium">
            Time zone
          </label>
          <select id={`${id}-zone`} value={draft.timezone} onChange={(e) => set('timezone', e.target.value)} aria-describedby={`${id}-zone-help`} className={`${FIELD} w-auto`}>
            {timeZoneOptions(initial.timezone).map((z) => (
              <option key={z} value={z}>
                {z}
              </option>
            ))}
          </select>
          <p id={`${id}-zone-help`} className="text-xs text-[var(--text-muted)]">
            The schedule keeps to this zone's clock, summer time included.
          </p>
        </div>

        <div data-testid="schedule-preview" aria-live="polite">
          {typeof preview === 'string' ? (
            <p className="text-[var(--warn)]">{preview}</p>
          ) : (
            <>
              <p className="font-medium">Next runs</p>
              <ul className="text-[var(--text-muted)]">
                {preview.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ul>
            </>
          )}
        </div>

        <div>
          <label htmlFor={`${id}-limit`} className="block font-medium">
            Time limit
          </label>
          <select
            id={`${id}-limit`}
            value={draft.timeLimitMinutes === null ? NO_TIME_LIMIT : String(draft.timeLimitMinutes)}
            onChange={(e) => set('timeLimitMinutes', e.target.value === NO_TIME_LIMIT ? null : Number(e.target.value))}
            aria-describedby={`${id}-limit-help`}
            className={`${FIELD} w-auto`}
          >
            {timeLimitOptions(initial.timeLimitMinutes).map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <p id={`${id}-limit-help`} className="text-xs text-[var(--text-muted)]">
            {draft.timeLimitMinutes === null
              ? 'A run goes on until it finishes or you stop it, however long that takes.'
              : 'A run still going after this is stopped, as Stop would, and marked Timed out. Time spent waiting counts.'}
          </p>
        </div>

        {targetFixed ? (
          <p data-testid="schedule-target">{targetText}</p>
        ) : (
          <fieldset className="space-y-1">
            <legend className="font-medium">Where the reply goes</legend>
            <label className="flex items-center gap-2">
              <input type="radio" name={`${id}-target`} checked={draft.targetKind === 'chat'} onChange={() => set('targetKind', 'chat')} />
              Add to a chat
            </label>
            {draft.targetKind === 'chat' && (
              <select aria-label="Chat" value={draft.chatId} onChange={(e) => set('chatId', e.target.value)} className={FIELD}>
                <option value="">Choose a chat…</option>
                {chatChoices.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title}
                  </option>
                ))}
              </select>
            )}
            <label className="flex items-center gap-2">
              <input type="radio" name={`${id}-target`} checked={draft.targetKind === 'project'} onChange={() => set('targetKind', 'project')} />
              New chat each run in a project
            </label>
            {draft.targetKind === 'project' && (
              <select aria-label="Project" value={draft.projectId} onChange={(e) => set('projectId', e.target.value)} className={FIELD}>
                <option value="">Choose a project…</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {projectDisplayNameById(projects, p.id)}
                  </option>
                ))}
              </select>
            )}
          </fieldset>
        )}

        {error && (
          <p role="alert" className="text-[var(--danger)]">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={close} disabled={saving} className="btn px-2.5 py-1">
            Cancel
          </button>
          <button type="button" onClick={() => void save()} disabled={saving} className="btn px-2.5 py-1">
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
