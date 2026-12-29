import { useEffect, useState, type JSX } from 'react';
import type { Profile } from '@otherbench/core/types/config.js';
import { engineTraits } from '@otherbench/core/domain/engine-traits.js';
import { ApiError, api } from '../../state/api.js';
import { useOtherBenchStore } from '../../state/store.js';

/** Whether a profile's chats run on Claude Code, which has its own list of skills. */
export function useHasOwnSkills(profile: Profile | null): boolean {
  const connection = useOtherBenchStore((s) => s.connections.find((c) => c.id === profile?.connectionId));
  return connection !== undefined && engineTraits(connection).runsOwnTools;
}

export const OWN_SKILLS = "This profile runs on Claude Code, which decides for itself which skills it uses, so there is nothing to switch here.";

/**
 * One skill on or off for one profile: the only place it is changed, on the Skills page and in a profile alike. Saved
 * at once. It reads the profile from the store, so two of them never disagree.
 */
export function SkillSwitch({ name, profileId, children }: { name: string; profileId: string; children: JSX.Element | string }): JSX.Element {
  const profile = useOtherBenchStore((s) => s.profiles.find((p) => p.id === profileId));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const on = !(profile?.skillsOff ?? []).includes(name);

  async function change(next: boolean): Promise<void> {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await inTurn(async () => {
        // The list as it is now: another switch may have just changed it.
        const off = useOtherBenchStore.getState().profiles.find((p) => p.id === profileId)?.skillsOff ?? [];
        const saved = await api.profiles.patch(profileId, { skillsOff: next ? off.filter((one) => one !== name) : [...new Set([...off, name])] });
        useOtherBenchStore.getState().upsertProfile(saved);
      });
    } catch (err) {
      console.error('[otherbench-web] failed to switch a skill:', err);
      setError(err instanceof ApiError ? err.message : "Couldn't save that. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <label className="flex min-w-0 items-start gap-2 text-sm">
        <input type="checkbox" aria-label={`Use ${name}${profile ? ` in ${profile.name}` : ''}`} checked={on} disabled={!profile} aria-busy={saving || undefined} onChange={(e) => void change(e.target.checked)} className="mt-1 shrink-0" />
        {children}
      </label>
      {error && (
        <p role="alert" className="text-xs text-[var(--danger)]">
          {error}
        </p>
      )}
    </>
  );
}

/** One change after the other, as each sends the profile's whole list. */
let last: Promise<unknown> = Promise.resolve();
function inTurn(act: () => Promise<void>): Promise<void> {
  const mine = last.then(act);
  last = mine.catch(() => undefined);
  return mine;
}

/** A profile's skills, in its form (Settings, Profiles). */
export function ProfileSkills({ profile }: { profile: Profile }): JSX.Element {
  const [names, setNames] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const own = useHasOwnSkills(profile);

  useEffect(() => {
    if (own) return;
    let gone = false;
    api.library.skills().then(
      (library) => !gone && setNames(library.skills.map((skill) => skill.name)),
      (err: unknown) => !gone && setError(err instanceof ApiError ? err.message : "Couldn't load the skills.")
    );
    return () => {
      gone = true;
    };
  }, [own]);

  return (
    <fieldset data-testid="profile-skills">
      <legend className="mb-1 text-xs font-medium text-[var(--text-muted)]">Skills</legend>
      {own ? (
        <p className="text-xs text-[var(--text-muted)]">{OWN_SKILLS}</p>
      ) : error ? (
        <p className="text-xs text-[var(--text-muted)]">{error}</p>
      ) : names === null ? (
        <p className="text-xs text-[var(--text-faint)]">Loading…</p>
      ) : names.length === 0 ? (
        <p className="text-xs text-[var(--text-faint)]">There are no skills yet. Import some in Settings &gt; Skills.</p>
      ) : (
        <>
          <p className="mb-1.5 text-xs text-[var(--text-muted)]">Saved as soon as you change one. Settings &gt; Skills shows what each does.</p>
          <div className="space-y-1">
            {names.map((name) => (
              <SkillSwitch key={name} name={name} profileId={profile.id}>
                <span className="min-w-0 break-words">{name}</span>
              </SkillSwitch>
            ))}
          </div>
        </>
      )}
    </fieldset>
  );
}
