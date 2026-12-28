import type { JSX } from 'react';
import { ENGINE_GROUP_NAMES, engineGroupOfReply, type EngineGroup } from '@otherbench/core/domain/engine-traits.js';
import type { Connection } from '@otherbench/core/types/config.js';
import type { CanonMessage } from '@otherbench/core/types/messages.js';

/**
 * The replies on a branch written by another AI than the reply before them, by
 * id, with who wrote each. Takes the whole branch, not only the part drawn. A
 * reply whose connection is gone is nobody's: neither it nor the one after it
 * is in the list.
 */
export function takeovers(path: CanonMessage[], connections: Connection[]): Map<string, EngineGroup> {
  const byId = new Map(connections.map((c) => [c.id, c]));
  const found = new Map<string, EngineGroup>();
  let before: EngineGroup | null = null;
  for (const m of path) {
    if (m.role !== 'assistant') continue;
    const known = m.producedBy !== null && byId.has(m.producedBy.connectionId);
    const group = known ? engineGroupOfReply(m, (id) => byId.get(id)) : null;
    if (group !== null && before !== null && group !== before) found.set(m.id, group);
    before = group;
  }
  return found;
}

/** Local and Other are no one AI's name. */
const WHO: Record<EngineGroup, string> = { ...ENGINE_GROUP_NAMES, local: 'A local model', other: 'Another AI' };

/** The thin line above the first reply of another AI (docs/features/switching-engines.md). */
export function EngineChangeLine({ group }: { group: EngineGroup }): JSX.Element {
  return (
    <div data-engine-change className="my-2 flex items-center gap-2 text-xs text-[var(--text-muted)]">
      <span aria-hidden="true" className="h-px flex-1 bg-[var(--border)]" />
      <span>{WHO[group]} took over from here</span>
      <span aria-hidden="true" className="h-px flex-1 bg-[var(--border)]" />
    </div>
  );
}
