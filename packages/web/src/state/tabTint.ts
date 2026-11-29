import type { Chat } from '@otherbench/core/ports/store.js';
import { parseViewTab } from '../viewer/items.js';
import { isAllAppsTab } from './allAppsTab.js';
import { parseAppTab } from './appTab.js';
import { parseProjectTab } from './projectTab.js';

/**
 * What a tab in the chat tab strip is, whose it is, and the tint that says so
 * (spec 2026-11-29-tab-tints-design). Tabs of one app or project share a tint,
 * so they read as a group. The tint comes from a hash of the owner's id and is
 * not stored anywhere: the same app has the same colour every session and on
 * every machine, with no setting to sync.
 */
export const TAB_TINT_COUNT = 6;

export type TabKind = 'chat' | 'file' | 'app' | 'project' | 'all-apps';

type OwnedChat = Pick<Chat, 'id' | 'appId' | 'projectId'>;

export function tabKind(tabId: string): TabKind {
  if (parseViewTab(tabId)) return 'file';
  if (parseProjectTab(tabId) !== null) return 'project';
  if (parseAppTab(tabId) !== null) return 'app';
  if (isAllAppsTab(tabId)) return 'all-apps';
  return 'chat';
}

/**
 * The app or project a tab belongs to, as `app:<id>` or `project:<id>`, or
 * null for none. A chat in an app belongs to the app, whatever its project.
 * A home tab belongs to the id it names, even when that app or project is gone.
 */
export function tabOwner(tabId: string, chats: readonly OwnedChat[]): string | null {
  const kind = tabKind(tabId);
  if (kind === 'app') return `app:${parseAppTab(tabId)}`;
  if (kind === 'project') return `project:${parseProjectTab(tabId)}`;
  if (kind !== 'chat') return null;
  const chat = chats.find((c) => c.id === tabId);
  if (!chat) return null;
  if (chat.appId) return `app:${chat.appId}`;
  if (chat.projectId) return `project:${chat.projectId}`;
  return null;
}

/** An owner's tint, 1..TAB_TINT_COUNT: 32-bit FNV-1a over the id. */
export function tintOf(owner: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < owner.length; i++) h = Math.imul(h ^ owner.charCodeAt(i), 0x01000193);
  return ((h >>> 0) % TAB_TINT_COUNT) + 1;
}

/** The tint of a tab, or null when it belongs to no app or project. */
export function tabTint(tabId: string, chats: readonly OwnedChat[]): number | null {
  const owner = tabOwner(tabId, chats);
  return owner === null ? null : tintOf(owner);
}
