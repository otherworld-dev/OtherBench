import { describe, expect, it } from 'vitest';
import { viewTabId } from '../viewer/items.js';
import { ALL_APPS_TAB_ID } from './allAppsTab.js';
import { appTabId } from './appTab.js';
import { projectTabId } from './projectTab.js';
import { TAB_TINT_COUNT, tabKind, tabOwner, tabTint, tintOf } from './tabTint.js';

const chats = [
  { id: 'a', appId: 'app1', projectId: 'p1' },
  { id: 'b', appId: null, projectId: 'p1' },
  { id: 'c', appId: null, projectId: null },
];

const fileTab = viewTabId('a', { kind: 'file', path: 'C:\\ws\\notes.md' });

describe('tabTint', () => {
  it('names the kind of each tab id', () => {
    expect(tabKind('a')).toBe('chat');
    expect(tabKind(appTabId('app1'))).toBe('app');
    expect(tabKind(projectTabId('p1'))).toBe('project');
    expect(tabKind(ALL_APPS_TAB_ID)).toBe('all-apps');
    expect(tabKind(fileTab)).toBe('file');
  });

  it('a chat belongs to its app, else its project, else nothing', () => {
    expect(tabOwner('a', chats)).toBe('app:app1');
    expect(tabOwner('b', chats)).toBe('project:p1');
    expect(tabOwner('c', chats)).toBeNull();
    expect(tabOwner('gone', chats)).toBeNull();
  });

  it('a home tab belongs to its own app or project; files and All apps to nothing', () => {
    expect(tabOwner(appTabId('app1'), chats)).toBe('app:app1');
    expect(tabOwner(projectTabId('p1'), chats)).toBe('project:p1');
    expect(tabOwner(ALL_APPS_TAB_ID, chats)).toBeNull();
    expect(tabOwner(fileTab, chats)).toBeNull();
  });

  it('tintOf is stable and always 1..6', () => {
    for (const id of ['a', 'app:app1', 'project:' + 'x'.repeat(500), 'app:café-日本']) {
      const t = tintOf(id);
      expect(Number.isInteger(t) && t >= 1 && t <= TAB_TINT_COUNT).toBe(true);
      expect(tintOf(id)).toBe(t);
    }
  });

  it('spreads owners over every tint', () => {
    const seen = new Set(Array.from({ length: 60 }, (_, i) => tintOf(`app:${i}`)));
    expect(seen.size).toBe(TAB_TINT_COUNT);
  });

  it('a chat and its app home tab share a tint; a chat with no owner has none', () => {
    expect(tabTint('a', chats)).toBe(tabTint(appTabId('app1'), chats));
    expect(tabTint('a', chats)).not.toBeNull();
    expect(tabTint('c', chats)).toBeNull();
  });
});
