import { describe, expect, it } from 'vitest';
import type { App, Chat } from '@otherbench/core/ports/store.js';
import { quickFindResults, type QuickFindItem } from './quickFindModel.js';

function app(id: string, name: string): App {
  return { id, name, workspace: null, workspaceRoot: '/r', githubRepo: null, linkedProjectId: null, defaultProfileId: null, deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null, folderId: null, open: true, sortOrder: 0, createdAt: 1, updatedAt: 1 };
}

function chat(id: string, title: string, over: Partial<Chat> = {}): Chat {
  return {
    id,
    title,
    profileId: 'p',
    headMessageId: null,
    workspace: null,
    runsOn: 'node-self',
    workspaceRoot: null,
    pinned: false,
    projectPinned: false,
    unread: false,
    autoMode: false,
    projectId: null,
    appId: 'A',
    memoryCursor: null,
    memoryExcluded: false,
    sortOrder: 0,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

const label = (i: QuickFindItem): string => (i.kind === 'app' ? `app:${i.app.id}` : i.kind === 'set' ? `set:${i.set.id}` : i.chat.id);
const apps = [app('A', 'Markaloud'), app('B', 'Budget')];

describe('quickFindResults (spec 2026-12-01-code-nav-design)', () => {
  it('with nothing typed lists the chats needing the user, then recent ones; never Chat-mode or archived chats', () => {
    const chats = [
      chat('old', 'Old', { updatedAt: 1 }),
      chat('new', 'New', { updatedAt: 5 }),
      chat('waits', 'Waits', { updatedAt: 2 }),
      chat('plain', 'Plain', { appId: null, updatedAt: 9 }),
      chat('gone', 'Gone', { archivedAt: 3, updatedAt: 9 }),
    ];
    expect(quickFindResults(chats, apps, '', new Set(['waits'])).map(label)).toEqual(['waits', 'new', 'old']);
  });

  it('typed, lists matching apps, then matching chats: needing the user first, then latest, archived last', () => {
    const chats = [
      chat('a1', 'Stripe portal', { updatedAt: 5 }),
      chat('a2', 'Stripe webhook', { updatedAt: 2 }),
      chat('a3', 'Stripe tiers', { appId: 'B', updatedAt: 9, archivedAt: 9 }),
      chat('a4', 'Landing page', { updatedAt: 9 }),
    ];
    expect(quickFindResults(chats, apps, 'stripe', new Set(['a2'])).map(label)).toEqual(['a2', 'a1', 'a3']);
    expect(quickFindResults(chats, apps, 'bud', new Set()).map(label)).toEqual(['app:B']);
    const [first] = quickFindResults(chats, apps, 'tiers', new Set());
    expect(first).toMatchObject({ kind: 'chat', archived: true, app: { id: 'B' } });
  });

  it('matches every word, in any order and case', () => {
    const chats = [chat('c', 'Fix the Stripe webhook retries')];
    expect(quickFindResults(chats, apps, 'RETRIES stripe', new Set()).map(label)).toEqual(['c']);
    expect(quickFindResults(chats, apps, 'stripe portal', new Set())).toEqual([]);
  });
});

describe('quickFindResults in Sets (spec 2026-12-02-tab-sets-design)', () => {
  it('finds Chat-mode chats too, and the sets by name first', () => {
    const chats = [chat('code', 'Budget fix', { updatedAt: 1 }), chat('plain', 'Budget plan', { appId: null, updatedAt: 2 })];
    const sets = [{ id: 's1', name: 'Budget week' }, { id: 's2', name: 'Other' }];
    expect(quickFindResults(chats, apps, 'budget', new Set(), sets).map(label)).toEqual(['set:s1', 'app:B', 'plain', 'code']);
    expect(quickFindResults(chats, apps, '', new Set(), sets).map(label)).toEqual(['plain', 'code']);
  });
});
