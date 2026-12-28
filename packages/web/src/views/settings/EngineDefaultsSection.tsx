import { useState, type JSX } from 'react';
import { ENGINE_GROUP_NAMES, engineProfiles, type EngineGroup } from '@otherbench/core/domain/engine-traits.js';
import type { AppSettings } from '@otherbench/core/ports/store.js';
import { api, ApiError } from '../../state/api.js';
import { applyFeatures, useFeatures } from '../../state/features.js';
import { useOtherBenchStore } from '../../state/store.js';

/**
 * "Carry on with" on the Profiles page: which profile the button of that name
 * offers for each AI that has one usable on this machine. A choice that is
 * gone shows as none, and is dropped the next time one is saved.
 */
export function EngineDefaultsSection(): JSX.Element | null {
  const profiles = useOtherBenchStore((s) => s.profiles);
  const connections = useOtherBenchStore((s) => s.connections);
  const selfNodeId = useOtherBenchStore((s) => s.machines?.self.id ?? '');
  const defaults = useFeatures((f) => f.engineDefaults);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const groups = engineProfiles({ profiles, connections, selfNodeId });
  if (groups.length === 0) return null;

  async function choose(group: EngineGroup, profileId: string): Promise<void> {
    const next: AppSettings['engineDefaults'] = {};
    for (const g of groups) {
      const id = g.group === group ? profileId : defaults[g.group];
      if (id && g.profiles.some((p) => p.id === id)) next[g.group] = id;
    }
    setSaving(true);
    setError(null);
    try {
      applyFeatures(await api.settings.patch({ engineDefaults: next }));
    } catch (err) {
      console.error('[otherbench-web] failed to save the profiles to carry on with:', err);
      setError(err instanceof ApiError ? err.message : "Couldn't save that. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-2 text-sm">
      <h3 className="text-sm font-semibold">Carry on with</h3>
      <p className="text-[var(--text-muted)]">
        When a reply stops because of a limit, a sign-in problem, service trouble or a refusal, you can carry on with another AI. Choose which profile each one uses.
      </p>
      {groups.map(({ group, profiles: usable }) => {
        const name = ENGINE_GROUP_NAMES[group];
        const chosen = usable.find((p) => p.id === defaults[group]);
        return (
          <label key={group} className="flex items-center gap-2">
            <span className="w-20 shrink-0">{name}</span>
            <select
              aria-label={`${name} profile to carry on with`}
              value={chosen?.id ?? ''}
              disabled={saving}
              onChange={(e) => void choose(group, e.target.value)}
              className="min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--bg-raised)] px-2 py-1"
            >
              <option value="">First one ({usable[0]!.name})</option>
              {usable.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        );
      })}
      {error && (
        <p role="alert" className="text-xs text-[var(--danger)]">
          {error}
        </p>
      )}
    </section>
  );
}
