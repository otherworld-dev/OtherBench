import type { App, Chat, Project } from '@otherbench/core/ports/store.js';
import { projectDisplayNameById } from '@otherbench/core/domain/projects.js';
import { itemName, parseViewTab } from '../viewer/items.js';
import { isAllAppsTab } from './allAppsTab.js';
import { parseAppTab } from './appTab.js';
import { parseProjectTab } from './projectTab.js';

export interface TabNames {
  chats: readonly Chat[];
  projects: Project[];
  projectsLoaded: boolean;
  apps: readonly App[];
  appsLoaded: boolean;
}

/** A tab's name; null for a chat this window hasn't loaded, whose tab isn't drawn. */
export function tabTitle(id: string, { chats, projects, projectsLoaded, apps, appsLoaded }: TabNames): string | null {
  const view = parseViewTab(id);
  if (view) return itemName(view.item);
  // Once the project list has arrived, a project that isn't in it is really gone: keep its tab, closable.
  const projectId = parseProjectTab(id);
  if (projectId !== null) return projectDisplayNameById(projects, projectId) ?? (projectsLoaded ? 'Missing project' : 'Loading…');
  // An app's home (spec 2026-10-20-code-tab-design), named like a project's.
  const appId = parseAppTab(id);
  if (appId !== null) return apps.find((a) => a.id === appId)?.name ?? (appsLoaded ? 'Missing app' : 'Loading…');
  if (isAllAppsTab(id)) return 'All apps';
  return chats.find((c) => c.id === id)?.title ?? null;
}

/**
 * The name of the app a tab's chat is filed under (a file tab goes by the chat it came from), for the small line
 * above the tab's title; null for a chat with no app, an app's own page (which already carries its name) or any
 * other page. A chat whose app is missing here (a synced row naming one this machine lacks) gets null too.
 */
export function tabAppName(id: string, { chats, apps }: Pick<TabNames, 'chats' | 'apps'>): string | null {
  const chat = chats.find((c) => c.id === (parseViewTab(id)?.chatId ?? id));
  if (!chat || chat.appId === null) return null;
  return apps.find((a) => a.id === chat.appId)?.name ?? null;
}

/** Where a tab's chat lives, for a list mixing them: its app or project, else Chat. Empty for a page, which names itself. */
export function tabOwnerName(id: string, { chats, projects, apps }: TabNames): string {
  const chat = chats.find((c) => c.id === (parseViewTab(id)?.chatId ?? id));
  if (!chat) return '';
  if (chat.appId !== null) return apps.find((a) => a.id === chat.appId)?.name ?? 'Code';
  return (chat.projectId !== null ? projectDisplayNameById(projects, chat.projectId) : null) ?? 'Chat';
}
