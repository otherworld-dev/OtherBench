import { useEffect, useState, type JSX } from 'react';
import { RELEASE_COMMAND_LIMITS, RELEASE_COMMAND_PLACES, RELEASE_COMMAND_PURPOSES, type ReleaseCommandPlace, type ReleaseCommandPurpose } from '@otherbench/core/domain/release-commands.js';
import { ApiError, api } from '../state/api.js';
import type { ReleaseCommandBody, ReleaseCommandView } from '../state/api/release-commands.js';

const FIELD = 'w-full rounded-sm border border-[var(--border-strong)] bg-[var(--bg)] px-2 py-1.5 text-sm';
const LABEL = 'label-caps mb-1 block text-[var(--text-muted)]';

const PURPOSE: Record<ReleaseCommandPurpose, string> = { check: 'Check', build: 'Build', sign: 'Sign', publish: 'Publish' };
const PLACE: Record<ReleaseCommandPlace, string> = { sandbox: 'Sandbox, no network', pc: 'This PC, as you', emulator: 'Android emulator, on this PC' };
const BLANK: ReleaseCommandBody = { name: '', purpose: 'check', place: 'sandbox', command: '', subfolder: '', timeoutMinutes: 20, optional: false, avd: '' };

const message = (err: unknown, fallback: string): string => (err instanceof ApiError ? err.message : fallback);

/**
 * The app's release commands (docs/features/release-commands.md): what an add-on may have OtherBench run to release
 * it. Each is approved here, as it is written: changing what runs, where, or for how long needs approving again.
 */
export function ReleaseCommandsSection({ appId }: { appId: string }): JSX.Element {
  const [commands, setCommands] = useState<ReleaseCommandView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  async function load(): Promise<void> {
    try {
      setCommands((await api.releaseCommands.list(appId)).commands);
    } catch (err) {
      setError(message(err, "Couldn't load the release commands."));
    }
  }
  useEffect(() => {
    let gone = false;
    api.releaseCommands.list(appId).then(
      (r) => !gone && setCommands(r.commands),
      (err: unknown) => !gone && setError(message(err, "Couldn't load the release commands."))
    );
    return () => {
      gone = true;
    };
  }, [appId]);

  return (
    <section data-testid="release-commands" className="space-y-2 border-t border-[var(--border)] pt-4 text-sm">
      <h3 className="text-sm font-semibold">Release commands</h3>
      <p className="text-[var(--text-muted)]">
        The commands an add-on may run to release this app. One runs only once you approve it here, exactly as written. Changing what it runs, where, or its time limit means
        approving it again. A command on this PC runs as you, with your access.
      </p>
      {error && (
        <p role="alert" className="text-xs text-[var(--danger)]">
          {error}
        </p>
      )}
      {commands?.map((c) => <CommandRow key={c.id} command={c} onChanged={load} />)}
      {commands !== null && commands.length === 0 && !adding && <p className="text-xs text-[var(--text-muted)]">None yet.</p>}
      {adding ? (
        <CommandEditor
          initial={BLANK}
          saveLabel="Add command"
          onCancel={() => setAdding(false)}
          onSave={async (body) => {
            await api.releaseCommands.create(appId, body);
            setAdding(false);
            await load();
          }}
        />
      ) : (
        <button type="button" className="btn px-2.5 py-1" onClick={() => setAdding(true)}>
          Add a command
        </button>
      )}
    </section>
  );
}

function CommandRow({ command: c, onChanged }: { command: ReleaseCommandView; onChanged: () => Promise<void> }): JSX.Element {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function act(fn: () => Promise<unknown>, fallback: string): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await onChanged();
    } catch (err) {
      setError(message(err, fallback));
    } finally {
      setBusy(false);
    }
  }

  if (editing) {
    return (
      <CommandEditor
        initial={c}
        saveLabel="Save"
        onCancel={() => setEditing(false)}
        onSave={async (body) => {
          await api.releaseCommands.update(c.id, body);
          setEditing(false);
          await onChanged();
        }}
      />
    );
  }
  return (
    <div data-testid={`release-command-${c.id}`} className="space-y-1 rounded-sm border border-[var(--border)] p-2">
      <div className="flex items-center gap-2">
        <span className="font-medium">{c.name}</span>
        <span className="text-xs text-[var(--text-muted)]">
          {PURPOSE[c.purpose]} · {PLACE[c.place]} · {c.timeoutMinutes} min{c.subfolder ? ` · in ${c.subfolder}` : ''}{c.avd ? ` · ${c.avd}` : ''}{c.optional ? ' · optional' : ''}
        </span>
        <span className="flex-1" />
        <span className={`text-xs ${c.approved ? 'text-[var(--success)]' : 'text-[var(--warning,var(--danger))]'}`}>{c.approved ? 'Approved' : 'Not approved'}</span>
      </div>
      <pre className="whitespace-pre-wrap break-all rounded-sm bg-[var(--bg)] px-2 py-1 font-mono text-xs">{c.command}</pre>
      <div className="flex gap-2">
        {!c.approved && (
          <button type="button" aria-disabled={busy || undefined} className="btn btn-primary px-2 py-0.5 text-xs" onClick={() => void act(() => api.releaseCommands.approve(c.id, c.hash), "Couldn't approve it.")}>
            Approve as shown
          </button>
        )}
        <button type="button" className="btn px-2 py-0.5 text-xs" onClick={() => setEditing(true)}>
          Edit
        </button>
        <button type="button" aria-disabled={busy || undefined} className="btn px-2 py-0.5 text-xs" onClick={() => void act(() => api.releaseCommands.remove(c.id), "Couldn't delete it.")}>
          Delete
        </button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-[var(--danger)]">
          {error}
        </p>
      )}
    </div>
  );
}

function CommandEditor(props: { initial: ReleaseCommandBody; saveLabel: string; onSave: (body: ReleaseCommandBody) => Promise<void>; onCancel: () => void }): JSX.Element {
  const [d, setD] = useState<ReleaseCommandBody>({ name: props.initial.name, purpose: props.initial.purpose, place: props.initial.place, command: props.initial.command, subfolder: props.initial.subfolder, timeoutMinutes: props.initial.timeoutMinutes, optional: props.initial.optional, avd: props.initial.avd });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof ReleaseCommandBody>(k: K, v: ReleaseCommandBody[K]): void => setD((x) => ({ ...x, [k]: v }));

  async function save(): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      await props.onSave({ ...d, name: d.name.trim(), command: d.command.trim(), subfolder: d.subfolder.trim(), optional: d.purpose === 'check' && d.optional, avd: d.place === 'emulator' ? d.avd.trim() : '' });
    } catch (err) {
      setError(message(err, "Couldn't save it."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-2 rounded-sm border border-[var(--border-strong)] p-2">
      <div className="grid grid-cols-2 gap-2">
        <label className="block">
          <span className={LABEL}>Name</span>
          <input value={d.name} maxLength={RELEASE_COMMAND_LIMITS.name} onChange={(e) => set('name', e.target.value)} className={FIELD} />
        </label>
        <label className="block">
          <span className={LABEL}>For</span>
          <select value={d.purpose} onChange={(e) => set('purpose', e.target.value as ReleaseCommandPurpose)} className={FIELD}>
            {RELEASE_COMMAND_PURPOSES.map((p) => (
              <option key={p} value={p}>
                {PURPOSE[p]}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className={LABEL}>Runs</span>
          <select value={d.place} onChange={(e) => set('place', e.target.value as ReleaseCommandPlace)} className={FIELD}>
            {RELEASE_COMMAND_PLACES.map((p) => (
              <option key={p} value={p}>
                {PLACE[p]}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className={LABEL}>Time limit (minutes)</span>
          <input type="number" min={RELEASE_COMMAND_LIMITS.minMinutes} max={RELEASE_COMMAND_LIMITS.maxMinutes} value={d.timeoutMinutes} onChange={(e) => set('timeoutMinutes', Number(e.target.value))} className={FIELD} />
        </label>
      </div>
      <label className="block">
        <span className={LABEL}>Command</span>
        <input value={d.command} maxLength={RELEASE_COMMAND_LIMITS.command} onChange={(e) => set('command', e.target.value)} placeholder="npm test" className={`${FIELD} font-mono`} />
      </label>
      <label className="block">
        <span className={LABEL}>Folder in the app (optional)</span>
        <input value={d.subfolder} maxLength={RELEASE_COMMAND_LIMITS.subfolder} onChange={(e) => set('subfolder', e.target.value)} placeholder="web" className={FIELD} />
      </label>
      {d.place === 'emulator' && (
        <label className="block">
          <span className={LABEL}>Emulator (AVD name)</span>
          <input value={d.avd} maxLength={RELEASE_COMMAND_LIMITS.avd} onChange={(e) => set('avd', e.target.value)} placeholder="Pixel_8_API_36" className={FIELD} />
          <span className="mt-1 block text-xs text-[var(--text-muted)]">OtherBench starts it with no window on a port of its own, read-only, runs the check with ANDROID_SERIAL set to it, and closes it after. A check only.</span>
        </label>
      )}
      {d.purpose === 'check' && (
        <label className="flex items-start gap-2 text-xs">
          <input type="checkbox" checked={d.optional} onChange={(e) => set('optional', e.target.checked)} className="mt-0.5" />
          <span>Optional: if it can&apos;t run on this machine, the release goes on and says it wasn&apos;t run. If it runs and fails, the release still stops.</span>
        </label>
      )}
      {error && (
        <p role="alert" className="text-xs text-[var(--danger)]">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <button type="button" aria-disabled={saving || undefined} className="btn btn-primary px-2 py-0.5 text-xs" onClick={() => void save()}>
          {saving ? 'Saving…' : props.saveLabel}
        </button>
        <button type="button" className="btn px-2 py-0.5 text-xs" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
