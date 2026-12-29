import { useEffect, useState, type JSX } from 'react';
import type { AppSettings } from '@otherbench/core/ports/store.js';
import { ApiError, api } from '../../state/api.js';
import { applyFeatures, refreshFeatures, useFeatures } from '../../state/features.js';
import { StartCommandsSection } from './StartCommandsSection.js';

type FeatureKey = 'githubEnabled' | 'nextcloudEnabled' | 'chatAgenda' | 'chatNotes' | 'gitRules' | NextcloudPartKey;
type NextcloudPartKey = 'nextcloudDeck' | 'nextcloudWiki' | 'nextcloudLinks' | 'appNotesToCollectives';

const FEATURES: { key: FeatureKey; label: string; detail: string }[] = [
  {
    key: 'githubEnabled',
    label: 'GitHub',
    detail: "Issues, pull requests and discussions in the Git tab, issues on each app's page, the GitHub inbox in the Overview, and the app form's GitHub repo. Git itself (commit, pull, push) keeps working.",
  },
  {
    key: 'nextcloudEnabled',
    label: 'Nextcloud',
    detail: "The Nextcloud tab in Code mode, Deck cards in the Overview, \"Deck #N\" links in messages, the app form's Nextcloud fields, and the copy of app notes in Collectives.",
  },
  {
    key: 'chatAgenda',
    label: 'Chat agenda',
    detail:
      "Off by default. The agent keeps a short topic and list of action points for each chat, shown in Code mode's Agenda tab and the Inspector's Agenda section. It starts with each chat's next reply.",
  },
  {
    key: 'chatNotes',
    label: 'Chat notes',
    detail: "Off by default. A My note button on the message bar opens a box above it for your own reminder about each chat. Only you see it: it's never sent to a model.",
  },
  {
    key: 'gitRules',
    label: 'Git safety rules',
    detail: 'Stops every AI committing straight to main, force-pushing, or pushing private branches to GitHub. Off by default. It checks the shell commands AIs run on this machine; your own git and the Git tab are not affected.',
  },
];

/** Shown under Nextcloud, and only usable while it is on: the Nextcloud tab's parts, and the app notes copy (spec 2026-12-08-nextcloud-tab-design). */
const NEXTCLOUD_PARTS: { key: NextcloudPartKey; label: string; detail: string }[] = [
  { key: 'nextcloudDeck', label: 'Deck', detail: 'The app\'s Deck board in the Nextcloud tab, and "Deck #N" links in messages. Off, an Overview card opens in Nextcloud in the browser.' },
  { key: 'nextcloudWiki', label: 'Wiki', detail: "The app's Collectives pages in the Nextcloud tab." },
  { key: 'nextcloudLinks', label: 'Links', detail: "The app's bookmarks in the Nextcloud tab." },
  {
    key: 'appNotesToCollectives',
    label: 'Copy app notes to Collectives',
    detail: "Keeps a copy of each app's notes on its wiki page in Collectives, for apps that have one set. Off, the notes stay on this machine only.",
  },
];

/**
 * GitHub and Nextcloud on or off on this machine. Off hides everything that
 * uses it and the server stops reaching it, the Overview's background check
 * included; each app keeps its repo, board and wiki for when it's turned back on.
 */
export function FeaturesPanel(): JSX.Element {
  const features = useFeatures();
  const [saving, setSaving] = useState<FeatureKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The switches as the server has them now, not as this window last heard.
  useEffect(() => refreshFeatures(), []);
  const on: Record<FeatureKey, boolean> = {
    githubEnabled: features.github,
    nextcloudEnabled: features.nextcloud,
    chatAgenda: features.chatAgenda,
    chatNotes: features.chatNotes,
    gitRules: features.gitRules,
    nextcloudDeck: features.deck,
    nextcloudWiki: features.wiki,
    nextcloudLinks: features.links,
    appNotesToCollectives: features.notesToCollectives,
  };

  async function toggle(key: FeatureKey, value: boolean): Promise<void> {
    setSaving(key);
    setError(null);
    try {
      const body: Partial<AppSettings> = { [key]: value };
      applyFeatures(await api.settings.patch(body));
    } catch (err) {
      console.error(`[otherbench-web] failed to change ${key}:`, err);
      setError(err instanceof ApiError ? err.message : "Couldn't save that. Please try again.");
    } finally {
      setSaving(null);
    }
  }

  return (
    <section className="max-w-xl space-y-4 text-sm">
      <h3 className="text-sm font-semibold">Features</h3>
      <p className="text-[var(--text-muted)]">
        Turn off what you don&apos;t use. Off hides it everywhere and OtherBench stops contacting it, in the background too. Your apps keep their settings for it, so turning it back on brings everything back. This
        applies to this machine only.
      </p>
      {FEATURES.map((f) => (
        <div key={f.key} className="space-y-3">
          <Switch feature={f} checked={on[f.key]} disabled={saving !== null} onChange={(value) => void toggle(f.key, value)} />
          {f.key === 'nextcloudEnabled' && (
            <div role="group" aria-label="Nextcloud parts" className="space-y-3 border-l border-[var(--border)] pl-4 ml-1.5">
              {NEXTCLOUD_PARTS.map((p) => (
                <Switch key={p.key} feature={p} checked={on[p.key]} disabled={saving !== null || !features.nextcloud} onChange={(value) => void toggle(p.key, value)} />
              ))}
            </div>
          )}
        </div>
      ))}
      {error && (
        <p role="alert" className="text-[var(--danger)]">
          {error}
        </p>
      )}
      <StartCommandsSection />
    </section>
  );
}

/** One feature's checkbox, its name and what it covers. */
function Switch({ feature, checked, disabled, onChange }: { feature: { key: FeatureKey; label: string; detail: string }; checked: boolean; disabled: boolean; onChange: (value: boolean) => void }): JSX.Element {
  return (
    <label className={`flex items-start gap-2 ${disabled ? 'opacity-70' : ''}`}>
      <input type="checkbox" data-testid={`feature-${feature.key}`} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="mt-1" />
      <span>
        <span className="font-medium">{feature.label}</span>
        <span className="block text-[var(--text-muted)]">{feature.detail}</span>
      </span>
    </label>
  );
}
