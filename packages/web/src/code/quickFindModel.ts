import type { App, Chat } from '@otherbench/core/ports/store.js';
import { titleMatches } from '../panes/sidebar/model.js';

/** One line of quick find: a Code chat, or an app. */
export type QuickFindItem = { kind: 'chat'; chat: Chat; app: App | null; archived: boolean } | { kind: 'app'; app: App };

/** How many lines quick find shows at most. */
export const QUICK_FIND_LIMIT = 30;
/** With nothing typed: the chats needing the user, then up to this many recent ones. */
const RECENT_COUNT = 12;

/**
 * What quick find lists for `query` (spec 2026-12-01-code-nav-design): Code mode's chats (those in an app) and the
 * apps. With nothing typed, the chats needing the user, then the most recent ones. Typed, the apps whose name
 * matches, then the chats whose title does: needing the user first, then latest activity, archived ones last.
 * Matching is the sidebar's (`titleMatches`).
 */
export function quickFindResults(chats: readonly Chat[], apps: readonly App[], query: string, needsYou: ReadonlySet<string>): QuickFindItem[] {
  const appById = new Map(apps.map((a) => [a.id, a]));
  const codeChats = chats.filter((c) => c.appId !== null);
  const asItem = (c: Chat): QuickFindItem => ({ kind: 'chat', chat: c, app: appById.get(c.appId ?? '') ?? null, archived: c.archivedAt !== null });
  const rank = (a: Chat, b: Chat): number => Number(needsYou.has(b.id)) - Number(needsYou.has(a.id)) || b.updatedAt - a.updatedAt;
  const q = query.trim();

  if (q === '') {
    const live = codeChats.filter((c) => c.archivedAt === null).sort(rank);
    const waiting = live.filter((c) => needsYou.has(c.id));
    const recent = live.filter((c) => !needsYou.has(c.id)).slice(0, RECENT_COUNT);
    return [...waiting, ...recent].slice(0, QUICK_FIND_LIMIT).map(asItem);
  }

  const appItems: QuickFindItem[] = apps.filter((a) => titleMatches(a.name, q)).map((app) => ({ kind: 'app', app }));
  const matching = codeChats.filter((c) => titleMatches(c.title, q));
  const live = matching.filter((c) => c.archivedAt === null).sort(rank);
  const archived = matching.filter((c) => c.archivedAt !== null).sort((a, b) => b.updatedAt - a.updatedAt);
  return [...appItems, ...[...live, ...archived].map(asItem)].slice(0, QUICK_FIND_LIMIT);
}
