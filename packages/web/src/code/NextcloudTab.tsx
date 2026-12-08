import type { JSX } from 'react';
import type { App } from '@otherbench/core/ports/store.js';
import type { NextcloudPart } from '../state/store.js';
import { DeckTab } from './DeckTab.js';
import { LinksTab } from './LinksTab.js';
import { WikiTab } from './WikiTab.js';

const LABELS: Record<NextcloudPart, string> = { deck: 'Deck', wiki: 'Wiki', links: 'Links' };

/**
 * The Code panel's Nextcloud tab (spec 2026-12-08-nextcloud-tab-design): a
 * Deck | Wiki | Links switcher over the part that's open, each as it was when
 * it was a tab of its own. Only the parts turned on in Settings are offered;
 * with one, there's nothing to switch and the switcher is left out.
 */
export function NextcloudTab({ app, owner, parts, part, onPick }: { app: App; owner: string; parts: readonly NextcloudPart[]; part: NextcloudPart; onPick: (part: NextcloudPart) => void }): JSX.Element {
  return (
    <div className="flex h-full min-h-0 flex-col">
      {parts.length > 1 && (
        <div role="group" aria-label="Nextcloud" className="flex shrink-0 gap-1 border-b border-[var(--border)] px-3 py-1.5">
          {parts.map((p) => (
            <button
              key={p}
              type="button"
              data-testid={`nextcloud-part-${p}`}
              aria-pressed={p === part}
              onClick={() => onPick(p)}
              className={`rounded px-2 py-0.5 text-xs ${p === part ? 'bg-[var(--bg-sunken)] font-medium text-[var(--text)]' : 'text-[var(--text-muted)] hover:bg-[var(--bg-sunken)] hover:text-[var(--text)]'}`}
            >
              {LABELS[p]}
            </button>
          ))}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {part === 'deck' ? <DeckTab key={owner} app={app} owner={owner} /> : part === 'wiki' ? <WikiTab key={owner} app={app} owner={owner} /> : <LinksTab key={app.id} app={app} />}
      </div>
    </div>
  );
}
