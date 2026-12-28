import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type {
  Store,
  Chat,
  App,
  Artifact,
  NewArtifactVersion,
  PushSubscriptionRecord,
  RemoteSession,
  Project,
  Attachment,
  UsageRecord,
  McpServer,
  Grant,
  AuditEntry,
  NewSchedule,
  NewScheduleRun,
  Schedule,
  ScheduleAttachment,
  SchedulePeerChange,
  ScheduleRun,
} from '../ports/store.js';
import type { Connection, ModelInfo, Profile, ToolPolicy } from '../types/config.js';
import type { CanonMessage, Part } from '../types/messages.js';
import type { PricingSnapshot } from '../types/usage.js';
import { DEFAULT_APP_SETTINGS } from '../domain/settings.js';
import type { MediaWorkflow } from '../domain/media-workflows.js';
import { MEMORY_VERSIONS_KEPT } from '../domain/memory.js';
import { APP_NOTES_VERSIONS_KEPT } from '../domain/app-notes.js';
import { SCHEDULE_RUNS_KEPT } from '../domain/schedule.js';
import { SCHEDULE_PEER_CHANGE_DAYS_KEPT, SCHEDULE_PEER_ROUTINE_KEPT } from '../domain/schedule-peers.js';

// ---------------------------------------------------------------------------
// Fixtures
//
// Every dependent entity below is seeded through its full referential chain
// (connection -> model -> profile -> chat -> message) rather than handed a
// bare, possibly-dangling foreign key. InMemoryStore doesn't care either
// way, but this suite also runs verbatim against a real SQLite schema
// (Task 9), which may enforce foreign keys -- a contract that only an
// FK-less fake could satisfy would defeat the point of sharing it.
// ---------------------------------------------------------------------------

function makeConnection(over: Partial<Connection> & { id: string }): Connection {
  return {
    name: 'Test Connection',
    kind: 'mock',
    baseUrl: null,
    secretRef: null,
    extraHeaders: {},
    status: 'unknown',
    statusMessage: null,
    checkedAt: null,
    ...over,
  };
}

function makeModel(over: Partial<ModelInfo> & { id: string; connectionId: string }): ModelInfo {
  return {
    modelId: 'test-model',
    displayName: 'Test Model',
    source: 'manual',
    supportsVision: false,
    supportsTools: false,
    supportsReasoning: false,
    contextWindow: null,
    maxOutput: null,
    priceInPer1m: null,
    priceOutPer1m: null,
    priceCachedPer1m: null,
    currency: 'USD',
    ...over,
  };
}

function makeProfile(
  over: Partial<Profile> & { id: string; connectionId: string; modelId: string }
): Profile {
  const toolPolicy: ToolPolicy = { fs: 'off', shell: false, mcpServerIds: [], approvalMode: 'always_ask' };
  return {
    name: 'Test Profile',
    description: null,
    colour: null,
    systemPrompt: null,
    params: {},
    toolPolicy,
    isDefault: false,
    archivedAt: null,
    ...over,
  };
}

function makeChatInput(over: { id: string; profileId: string } & Partial<Chat>) {
  return {
    title: 'Test Chat',
    headMessageId: null,
    workspace: null,
    pinned: false,
    archivedAt: null,
    ...over,
  };
}

function makeMessageInput(over: { id: string; chatId: string } & Partial<CanonMessage>) {
  const defaultParts: Part[] = [{ type: 'text', text: 'hello' }];
  return {
    parentId: null,
    role: 'user',
    parts: defaultParts,
    status: 'complete',
    error: null,
    producedBy: null,
    ...over,
  } satisfies Omit<CanonMessage, 'createdAt'> & { createdAt?: number };
}

function makeAttachment(over: Partial<Attachment> & { id: string; chatId: string }): Attachment {
  return {
    messageId: null,
    filename: 'test.txt',
    mime: 'text/plain',
    size: 4,
    sha256: 'deadbeef',
    storagePath: '/tmp/test.txt',
    extractedText: null,
    ...over,
  };
}

const zeroPricing: PricingSnapshot = {
  priceInPer1m: null,
  priceOutPer1m: null,
  priceCachedPer1m: null,
  currency: 'USD',
};

function makeUsageRecord(
  over: Partial<UsageRecord> & {
    id: string;
    chatId: string;
    messageId: string;
    profileId: string;
    connectionId: string;
    modelId: string;
  }
): UsageRecord {
  return {
    tokensIn: 10,
    tokensOut: 20,
    tokensCached: 0,
    tokensReasoning: 0,
    costEstimate: null,
    pricingSnapshot: zeroPricing,
    latencyMs: 100,
    ...over,
  };
}

function makeMcpServer(over: Partial<McpServer> & { id: string }): McpServer {
  return {
    name: 'Test MCP',
    transport: 'stdio',
    command: 'node',
    args: [],
    envRefs: {},
    url: null,
    headerRefs: {},
    enabled: true,
    status: 'unknown',
    toolsCache: null,
    oauth: null,
    ...over,
  };
}

function makeGrant(over: Partial<Grant> & { id: string }): Grant {
  return {
    chatId: null,
    profileId: null,
    toolName: 'fs.read',
    source: 'fs',
    scope: 'chat',
    constraint: null,
    expiresAt: null,
    ...over,
  };
}

function makeAuditInput(over: { id: string; chatId: string; messageId: string } & Partial<AuditEntry>) {
  return {
    toolName: 'fs.read',
    argsRedacted: {},
    resultSummary: 'ok',
    durationMs: 5,
    grantedBy: 'user',
    ...over,
  } satisfies Omit<AuditEntry, 'createdAt'> & { createdAt?: number };
}

interface SeededProfile {
  profileId: string;
  connectionId: string;
  modelId: string;
}

/** Seeds a connection + model + profile referential chain, returns the ids created. */
function seedProfile(store: Store, id: string): SeededProfile {
  const connectionId = `${id}::conn`;
  const modelId = `${id}::model`;
  store.connections.create(makeConnection({ id: connectionId }));
  store.models.create(makeModel({ id: modelId, connectionId }));
  store.profiles.create(makeProfile({ id, connectionId, modelId }));
  return { profileId: id, connectionId, modelId };
}

interface SeededChat extends SeededProfile {
  chat: Chat;
}

/** Seeds a full connection -> model -> profile -> chat chain. */
function seedChat(store: Store, id: string): SeededChat {
  const seededProfile = seedProfile(store, `${id}::profile`);
  const chat = store.chats.create(makeChatInput({ id, profileId: seededProfile.profileId }));
  return { chat, ...seededProfile };
}

/**
 * Asserts a defaulted timestamp is a real "now"-ish value, not just any
 * number -- `expect.any(Number)` alone would also pass for a default of `0`
 * or `-1`, which is exactly the kind of bug this contract is meant to catch.
 */
function expectRecentTimestamp(value: number): void {
  expect(value).toBeGreaterThan(0);
  expect(value).toBeLessThanOrEqual(Date.now());
  expect(Date.now() - value).toBeLessThan(5_000);
}

// ---------------------------------------------------------------------------
// The shared contract
// ---------------------------------------------------------------------------

/**
 * Registers a full `describe` block of behavioural tests against any `Store`
 * implementation, so a fake (InMemoryStore) and a real adapter (SQLite,
 * Task 9) are held to the identical suite and cannot drift apart.
 *
 * @param name       Label for the describe block (e.g. "InMemoryStore", "SqliteStore").
 * @param makeStore  Builds a fresh, empty store for each test.
 * @param teardown   Optional per-test cleanup (e.g. close + unlink a temp DB
 *                    file). When omitted, `store.close()` is called for you.
 */
export function runStoreContract(
  name: string,
  makeStore: () => Store | Promise<Store>,
  teardown?: (store: Store) => void | Promise<void>
): void {
  describe(`Store contract: ${name}`, () => {
    let store: Store;

    beforeEach(async () => {
      store = await makeStore();
    });

    afterEach(async () => {
      if (teardown) {
        await teardown(store);
      } else {
        store.close();
      }
    });

    it('connections: create/get round-trip', () => {
      store.connections.create(makeConnection({ id: 'conn-a', name: 'My Connection' }));
      expect(store.connections.get('conn-a')).toMatchObject({ id: 'conn-a', name: 'My Connection' });
      expect(store.connections.get('does-not-exist')).toBeNull();
    });

    it('models: create/get round-trip', () => {
      store.connections.create(makeConnection({ id: 'conn-a' }));
      store.models.create(makeModel({ id: 'model-a', connectionId: 'conn-a', displayName: 'GPT Test' }));
      expect(store.models.get('model-a')).toMatchObject({ id: 'model-a', displayName: 'GPT Test' });
    });

    it('profiles: create/get round-trip', () => {
      store.connections.create(makeConnection({ id: 'conn-a' }));
      store.models.create(makeModel({ id: 'model-a', connectionId: 'conn-a' }));
      store.profiles.create(makeProfile({ id: 'profile-a', connectionId: 'conn-a', modelId: 'model-a', name: 'My Profile' }));
      expect(store.profiles.get('profile-a')).toMatchObject({ id: 'profile-a', name: 'My Profile' });
    });

    it('chats: create/get round-trip, defaulting createdAt/updatedAt', () => {
      const { profileId } = seedProfile(store, 'profile-a');
      const created = store.chats.create(makeChatInput({ id: 'chat-a', profileId, title: 'My Chat' }));

      expectRecentTimestamp(created.createdAt);
      expectRecentTimestamp(created.updatedAt);
      expect(store.chats.get('chat-a')).toMatchObject({ id: 'chat-a', title: 'My Chat', profileId });
    });

    it('chats: sortOrder defaults to createdAt and round-trips through create, update and list', () => {
      const { profileId } = seedProfile(store, 'profile-a');
      const created = store.chats.create(makeChatInput({ id: 'chat-a', profileId, createdAt: 1000 }));
      expect(created.sortOrder).toBe(1000);
      expect(store.chats.create(makeChatInput({ id: 'chat-b', profileId, sortOrder: 2.5 })).sortOrder).toBe(2.5);
      store.chats.update('chat-a', { sortOrder: 1234.75 });
      expect(store.chats.get('chat-a')!.sortOrder).toBe(1234.75);
      expect(store.chats.list().find((c) => c.id === 'chat-a')!.sortOrder).toBe(1234.75);
    });

    it('chats: autoMode defaults to false and round-trips through create and update', () => {
      const { profileId } = seedProfile(store, 'profile-a');
      const created = store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
      expect(created.autoMode).toBe(false);
      expect(store.chats.get('chat-a')!.autoMode).toBe(false);

      store.chats.update('chat-a', { autoMode: true });
      expect(store.chats.get('chat-a')!.autoMode).toBe(true);
      expect(store.chats.list().find((c) => c.id === 'chat-a')!.autoMode).toBe(true);

      store.chats.create(makeChatInput({ id: 'chat-b', profileId, autoMode: true }));
      expect(store.chats.get('chat-b')!.autoMode).toBe(true);
    });

    it('chats: planMode defaults to false and round-trips through create and update', () => {
      const { profileId } = seedProfile(store, 'profile-a');
      expect(store.chats.create(makeChatInput({ id: 'chat-a', profileId })).planMode).toBe(false);
      store.chats.update('chat-a', { planMode: true });
      expect(store.chats.get('chat-a')!.planMode).toBe(true);
      expect(store.chats.list().find((c) => c.id === 'chat-a')!.planMode).toBe(true);
      store.chats.create(makeChatInput({ id: 'chat-b', profileId, planMode: true }));
      expect(store.chats.get('chat-b')!.planMode).toBe(true);
    });

    it('transaction: returns what fn returns and keeps its writes; a nested one just runs', () => {
      const { profileId } = seedProfile(store, 'profile-a');
      const result = store.transaction(() => {
        store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
        return store.transaction(() => 'inner');
      });
      expect(result).toBe('inner');
      expect(store.chats.get('chat-a')).not.toBeNull();
    });

    it('transaction: a throw inside leaves nothing written, in any repo, and is rethrown', () => {
      const { profileId } = seedProfile(store, 'profile-a');
      store.chats.create(makeChatInput({ id: 'chat-kept', profileId, title: 'Before' }));
      const before = store.messages.create(makeMessageInput({ id: 'm-kept', chatId: 'chat-kept' })).parts;
      store.jobChats.add('chat-kept', '/jobs/before');

      expect(() =>
        store.transaction(() => {
          store.chats.create(makeChatInput({ id: 'chat-new', profileId }));
          store.messages.create(makeMessageInput({ id: 'm-new', chatId: 'chat-new' }));
          store.chats.update('chat-kept', { title: 'After' });
          store.messages.updateParts('m-kept', [{ type: 'text', text: 'changed' }]);
          store.connections.create(makeConnection({ id: 'conn-new' }));
          store.jobChats.add('chat-kept', '/jobs/after');
          store.settings.update({ deckStartCommand: '/start' });
          throw new Error('half way');
        })
      ).toThrow('half way');

      expect(store.chats.get('chat-new')).toBeNull();
      expect(store.messages.get('m-new')).toBeNull();
      expect(store.chats.get('chat-kept')!.title).toBe('Before');
      expect(store.messages.get('m-kept')!.parts).toEqual(before);
      expect(store.connections.get('conn-new')).toBeNull();
      expect(store.jobChats.folderFor('chat-kept')).toBe('/jobs/before');
      expect(store.settings.get().deckStartCommand).toBe(DEFAULT_APP_SETTINGS.deckStartCommand);
      // And the store still works afterwards.
      store.chats.create(makeChatInput({ id: 'chat-new', profileId }));
      expect(store.chats.get('chat-new')).not.toBeNull();
    });

    it('transaction: a throw in the outer one undoes what a nested one wrote', () => {
      const { profileId } = seedProfile(store, 'profile-a');
      expect(() =>
        store.transaction(() => {
          store.transaction(() => store.chats.create(makeChatInput({ id: 'chat-inner', profileId })));
          throw new Error('after the inner one');
        })
      ).toThrow('after the inner one');
      expect(store.chats.get('chat-inner')).toBeNull();
    });

    describe('apps', () => {
      function makeAppInput(over: { id: string } & Partial<App>) {
        return { name: 'Test App', ...over };
      }

      it('create/get round-trip, with the links null, sortOrder 0 and the timestamps now', () => {
        const created = store.apps.create(makeAppInput({ id: 'a1', name: 'Alpha' }));
        expect(created).toMatchObject({ workspace: null, githubRepo: null, linkedProjectId: null, defaultProfileId: null, sortOrder: 0 });
        expectRecentTimestamp(created.createdAt);
        expectRecentTimestamp(created.updatedAt);
        expect(store.apps.get('a1')).toEqual(created);
        expect(store.apps.get('does-not-exist')).toBeNull();
      });

      it("keeps an app's Nextcloud links", () => {
        const created = store.apps.create(makeAppInput({ id: 'a1', name: 'Alpha', deckBoardId: 12, wikiCollective: 'Otherworld Dev', wikiPagePath: 'Products/Alpha', bookmarkTag: 'alpha' }));
        expect(created).toMatchObject({ deckBoardId: 12, wikiCollective: 'Otherworld Dev', wikiPagePath: 'Products/Alpha', bookmarkTag: 'alpha' });
        expect(store.apps.update('a1', { deckBoardId: null, bookmarkTag: 'beta' })).toMatchObject({ deckBoardId: null, bookmarkTag: 'beta', wikiPagePath: 'Products/Alpha' });
        expect(store.apps.create(makeAppInput({ id: 'a2', name: 'Beta' }))).toMatchObject({ deckBoardId: null, wikiCollective: null, wikiPagePath: null, bookmarkTag: null });
      });

      it("keeps an app's remotes and the one to clone from, and reads a new app's as none", () => {
        const remotes = [
          { name: 'origin', url: 'https://git.example.com/me/alpha.git' },
          { name: 'github', url: 'git@github.com:me/alpha.git' },
        ];
        const created = store.apps.create(makeAppInput({ id: 'a1', name: 'Alpha', remotes, cloneRemote: 'origin' }));
        expect(created).toMatchObject({ remotes, cloneRemote: 'origin' });
        expect(store.apps.get('a1')).toMatchObject({ remotes, cloneRemote: 'origin' });
        expect(store.apps.update('a1', { remotes: [remotes[1]!], cloneRemote: null })).toMatchObject({ remotes: [remotes[1]], cloneRemote: null });
        expect(store.apps.create(makeAppInput({ id: 'a2', name: 'Beta' }))).toMatchObject({ remotes: [], cloneRemote: null });
      });

      it('update persists a patch (a bare workspaceRoot is a folder on this machine) and delete is idempotent', () => {
        store.apps.create(makeAppInput({ id: 'a1', githubRepo: 'o/n', linkedProjectId: 'not-here' }));
        const updated = store.apps.update('a1', { name: 'Renamed', workspaceRoot: '/ws', githubRepo: null, sortOrder: 3 });
        const workspace = { kind: 'machine', nodeId: store.nodes.self().id, root: '/ws' };
        expect(updated).toMatchObject({ name: 'Renamed', workspace, githubRepo: null, linkedProjectId: 'not-here', sortOrder: 3 });
        expect(updated).not.toHaveProperty('workspaceRoot');
        expect(() => store.apps.update('does-not-exist', { name: 'x' })).toThrow(Error);
        store.apps.delete('a1');
        expect(store.apps.get('a1')).toBeNull();
        expect(() => store.apps.delete('a1')).not.toThrow();
      });

      it('list orders by sortOrder, then name ignoring ASCII case, then id', () => {
        store.apps.create(makeAppInput({ id: 'p3', name: 'beta', sortOrder: 1 }));
        store.apps.create(makeAppInput({ id: 'p5', name: 'Same', sortOrder: 1 }));
        store.apps.create(makeAppInput({ id: 'p2', name: 'Alpha', sortOrder: 1 }));
        store.apps.create(makeAppInput({ id: 'p4', name: 'same', sortOrder: 1 }));
        store.apps.create(makeAppInput({ id: 'p1', name: 'Zed', sortOrder: 0 }));
        expect(store.apps.list().map((a) => a.id)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
      });

      it('chats: appId defaults to null and round-trips; deleting the app clears it on its chats only', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.apps.create(makeAppInput({ id: 'a1' }));
        store.apps.create(makeAppInput({ id: 'a2' }));
        expect(store.chats.create(makeChatInput({ id: 'c0', profileId })).appId).toBeNull();
        store.chats.create(makeChatInput({ id: 'c1', profileId, appId: 'a1' }));
        store.chats.create(makeChatInput({ id: 'c2', profileId, appId: 'a2' }));
        expect(store.chats.get('c1')!.appId).toBe('a1');

        store.apps.delete('a1');

        expect(store.chats.get('c1')).toMatchObject({ appId: null });
        expect(store.chats.get('c2')!.appId).toBe('a2');
      });
    });

    describe('app folders', () => {
      function makeAppInput(over: { id: string } & Partial<App>) {
        return { name: 'Test App', ...over };
      }

      it('create/get round-trip, with sortOrder 0 and the timestamps now; an unknown id is null', () => {
        const created = store.appFolders.create({ id: 'f1', name: 'Work' });
        expect(created).toMatchObject({ id: 'f1', name: 'Work', sortOrder: 0 });
        expectRecentTimestamp(created.createdAt);
        expect(store.appFolders.get('f1')).toEqual(created);
        expect(store.appFolders.get('nope')).toBeNull();
        expect(store.appFolders.update('f1', { name: 'Play', sortOrder: 2 })).toMatchObject({ name: 'Play', sortOrder: 2 });
      });

      it('lists by sortOrder, then name (case-insensitive), then id', () => {
        store.appFolders.create({ id: 'f3', name: 'beta', sortOrder: 1 });
        store.appFolders.create({ id: 'f5', name: 'Same', sortOrder: 1 });
        store.appFolders.create({ id: 'f2', name: 'Alpha', sortOrder: 1 });
        store.appFolders.create({ id: 'f4', name: 'same', sortOrder: 1 });
        store.appFolders.create({ id: 'f1', name: 'Zed', sortOrder: 0 });
        expect(store.appFolders.list().map((f) => f.id)).toEqual(['f1', 'f2', 'f3', 'f4', 'f5']);
      });

      it("an app's folderId defaults to null, round-trips, and deleting the folder clears it on its apps only", () => {
        store.appFolders.create({ id: 'f1', name: 'One' });
        store.appFolders.create({ id: 'f2', name: 'Two' });
        expect(store.apps.create(makeAppInput({ id: 'a0' })).folderId).toBeNull();
        store.apps.create(makeAppInput({ id: 'a1', folderId: 'f1' }));
        store.apps.create(makeAppInput({ id: 'a2', folderId: 'f2' }));
        expect(store.apps.get('a1')!.folderId).toBe('f1');
        expect(store.apps.update('a0', { folderId: 'f1' }).folderId).toBe('f1');

        store.appFolders.delete('f1');

        expect(store.appFolders.get('f1')).toBeNull();
        expect(store.apps.get('a1')).toMatchObject({ folderId: null });
        expect(store.apps.get('a0')).toMatchObject({ folderId: null });
        expect(store.apps.get('a2')!.folderId).toBe('f2');
        expect(() => store.appFolders.delete('f1')).not.toThrow();
      });
    });

    describe('issue ticks', () => {
      it('set upserts a tick, a later through replaces an earlier one, and list returns them all', () => {
        expect(store.issueTicks.list()).toEqual([]);
        const first = store.issueTicks.set('a1', 7, '2026-10-01T00:00:00Z');
        expect(first).toMatchObject({ appId: 'a1', number: 7, through: '2026-10-01T00:00:00Z' });
        expectRecentTimestamp(first.updatedAt);
        store.issueTicks.set('a1', 8, '2026-10-02T00:00:00Z');
        store.issueTicks.set('a1', 7, '2026-10-05T00:00:00Z');
        const list = store.issueTicks.list().map((t) => ({ appId: t.appId, number: t.number, through: t.through }));
        expect(list).toHaveLength(2);
        expect(list).toContainEqual({ appId: 'a1', number: 7, through: '2026-10-05T00:00:00Z' });
        expect(list).toContainEqual({ appId: 'a1', number: 8, through: '2026-10-02T00:00:00Z' });
      });

      it('set never lowers through: an earlier one leaves the later in place and returns it', () => {
        store.issueTicks.set('a1', 7, '2026-10-05T00:00:00Z');
        expect(store.issueTicks.set('a1', 7, '2026-10-01T00:00:00Z')).toMatchObject({ appId: 'a1', number: 7, through: '2026-10-05T00:00:00Z' });
        // The same moment written another way is not later either.
        expect(store.issueTicks.set('a1', 7, '2026-10-05T00:00:00.000Z').through).toBe('2026-10-05T00:00:00Z');
        expect(store.issueTicks.list()).toMatchObject([{ appId: 'a1', number: 7, through: '2026-10-05T00:00:00Z' }]);
        store.issueTicks.set('a1', 7, '2026-10-06T00:00:00Z');
        expect(store.issueTicks.list()).toMatchObject([{ through: '2026-10-06T00:00:00Z' }]);
      });

      it("deleteForApp removes only that app's ticks, and deleting an app removes its ticks", () => {
        store.apps.create({ id: 'a1', name: 'One' });
        store.apps.create({ id: 'a2', name: 'Two' });
        store.issueTicks.set('a1', 1, '2026-10-01T00:00:00Z');
        store.issueTicks.set('a2', 1, '2026-10-01T00:00:00Z');
        store.issueTicks.set('a2', 2, '2026-10-01T00:00:00Z');
        store.issueTicks.deleteForApp('a1');
        expect(store.issueTicks.list().map((t) => t.appId)).toEqual(['a2', 'a2']);
        expect(() => store.issueTicks.deleteForApp('a1')).not.toThrow();
        store.apps.delete('a2');
        expect(store.issueTicks.list()).toEqual([]);
      });
    });

    describe('chat sends', () => {
      const row = (over: Record<string, unknown> = {}) => ({
        id: 's1', chainId: 'r0', depth: 1, fromChatId: 'A', fromMessageId: 'r0', toChatId: 'B', createdChat: false,
        text: 'do it', status: 'queued' as const, toReplyId: null, replyText: null, reason: null, resumedAs: null, ...over,
      });

      const REMOTE_DEFAULTS = {
        toNode: null, fromNode: null, toAppId: null, fromTitle: null, handedAt: null, reportedAt: null,
        stopPending: null, heldReason: null, heldSeen: false, chainBase: 0, handoverTried: false,
      };

      it('create and get round-trip every field', () => {
        const made = store.chatSends.create({ ...row({ createdChat: true }), createdAt: 1000 });
        expect(made).toEqual({ ...row({ createdChat: true }), ...REMOTE_DEFAULTS, createdAt: 1000, finishedAt: null });
        expect(store.chatSends.get('s1')).toEqual(made);
        expect(store.chatSends.get('nope')).toBeNull();
      });

      it('round-trips the remote fields', () => {
        const remote = {
          toNode: 'nB', fromNode: 'nA', toAppId: 'app1', fromTitle: 'Finance', handedAt: 5, reportedAt: 6,
          stopPending: 'Stop.', heldReason: 'B is off.', heldSeen: true, chainBase: 3, handoverTried: true,
        };
        const made = store.chatSends.create({ ...row(), ...remote, createdAt: 1000 });
        expect(made).toEqual({ ...row(), ...remote, createdAt: 1000, finishedAt: null });
        expect(store.chatSends.get('s1')).toEqual(made);
      });

      it('defaults the remote fields', () => {
        expect(store.chatSends.create(row())).toMatchObject(REMOTE_DEFAULTS);
      });

      it('update sets toChatId, the remote fields and heldSeen', () => {
        store.chatSends.create(row());
        const updated = store.chatSends.update('s1', { toChatId: 'C', toNode: 'nB', handedAt: 7, reportedAt: 8, stopPending: 'x', heldReason: 'off', heldSeen: true, handoverTried: true });
        expect(updated).toMatchObject({ toChatId: 'C', toNode: 'nB', handedAt: 7, reportedAt: 8, stopPending: 'x', heldReason: 'off', heldSeen: true, handoverTried: true });
        expect(store.chatSends.update('s1', { toNode: null, stopPending: null, heldReason: null, heldSeen: false })).toMatchObject({ toNode: null, stopPending: null, heldReason: null, heldSeen: false });
      });

      it('remoteWork lists only rows that owe the other machine something, oldest first', () => {
        store.chatSends.create({ ...row({ id: 'r1' }), createdAt: 1 });
        store.chatSends.create({ ...row({ id: 'r2', toNode: 'nB' }), createdAt: 2 });
        store.chatSends.create({ ...row({ id: 'r3', toNode: 'nB', status: 'stopped', stopPending: 'Stop.' }), createdAt: 3 });
        store.chatSends.create({ ...row({ id: 'r4', fromNode: 'nA', status: 'replied' }), createdAt: 4 });
        store.chatSends.create({ ...row({ id: 'r5', fromNode: 'nA', status: 'replied', reportedAt: 9 }), createdAt: 5 });
        store.chatSends.create({ ...row({ id: 'r6', toNode: 'nB', status: 'running' }), createdAt: 6 });
        expect(store.chatSends.remoteWork().map((s) => s.id)).toEqual(['r2', 'r3', 'r4']);
      });

      it('update sets only the fields it is given', () => {
        store.chatSends.create(row());
        const updated = store.chatSends.update('s1', { status: 'replied', toReplyId: 'rb', replyText: 'ok', finishedAt: 2000 });
        expect(updated).toMatchObject({ status: 'replied', toReplyId: 'rb', replyText: 'ok', finishedAt: 2000, reason: null, resumedAs: null, text: 'do it' });
        expect(store.chatSends.update('s1', { resumedAs: 'r9' })).toMatchObject({ status: 'replied', resumedAs: 'r9' });
      });

      it('finds rows by sending reply, by working reply, by resume, by chain and by sender, oldest first', () => {
        store.chatSends.create({ ...row({ id: 's2', toChatId: 'C', toReplyId: 'rc' }), createdAt: 20 });
        store.chatSends.create({ ...row({ id: 's1', toReplyId: 'rb', resumedAs: 'r5' }), createdAt: 10 });
        store.chatSends.create({ ...row({ id: 's3', chainId: 'x', fromChatId: 'B', fromMessageId: 'rb', toChatId: 'C', depth: 2 }), createdAt: 30 });
        expect(store.chatSends.byFromMessage('r0').map((s) => s.id)).toEqual(['s1', 's2']);
        expect(store.chatSends.byToReply('rc').map((s) => s.id)).toEqual(['s2']);
        expect(store.chatSends.byResumedAs('r5').map((s) => s.id)).toEqual(['s1']);
        expect(store.chatSends.byChain('r0').map((s) => s.id)).toEqual(['s1', 's2']);
        expect(store.chatSends.byFromChat('B').map((s) => s.id)).toEqual(['s3']);
        expect(store.chatSends.byToChat('C').map((s) => s.id)).toEqual(['s2', 's3']);
      });

      it('unresumed lists settled rows whose group has not gone back to its sender, oldest first', () => {
        store.chatSends.create({ ...row({ id: 'a', status: 'replied' }), createdAt: 1 });
        store.chatSends.create({ ...row({ id: 'b', status: 'running' }), createdAt: 2 });
        store.chatSends.create({ ...row({ id: 'c', status: 'failed', resumedAs: 'r9' }), createdAt: 3 });
        store.chatSends.create({ ...row({ id: 'd', status: 'stopped' }), createdAt: 4 });
        expect(store.chatSends.unresumed().map((s) => s.id)).toEqual(['a', 'd']);
      });

      it('unsettled lists only queued and running rows, oldest first', () => {
        store.chatSends.create({ ...row({ id: 'b', status: 'running' }), createdAt: 2 });
        store.chatSends.create({ ...row({ id: 'a' }), createdAt: 1 });
        store.chatSends.create({ ...row({ id: 'c', status: 'replied' }), createdAt: 3 });
        store.chatSends.create({ ...row({ id: 'd', status: 'dropped' }), createdAt: 4 });
        expect(store.chatSends.unsettled().map((s) => s.id)).toEqual(['a', 'b']);
      });
    });

    describe('projects', () => {
      function makeProjectInput(over: { id: string } & Partial<Project>) {
        return { name: 'Test Project', workspace: null, defaultProfileId: null, ...over };
      }

      it('create/get round-trip, defaulting sortOrder to 0 and the timestamps to now', () => {
        const workspace = { kind: 'location' as const, locationId: 'loc-a', subpath: 'alpha' };
        store.locations.create({ id: 'loc-a', name: 'Work' });
        const created = store.projects.create(makeProjectInput({ id: 'proj-a', name: 'Alpha', workspace }));
        expect(created.workspace).toEqual(workspace);
        expect(created.sortOrder).toBe(0);
        expectRecentTimestamp(created.createdAt);
        expectRecentTimestamp(created.updatedAt);
        expect(store.projects.get('proj-a')).toEqual(created);
        expect(store.projects.get('does-not-exist')).toBeNull();
      });

      it('list orders by sortOrder, then name ignoring ASCII case, then id', () => {
        store.projects.create(makeProjectInput({ id: 'p3', name: 'beta', sortOrder: 1 }));
        store.projects.create(makeProjectInput({ id: 'p5', name: 'Same', sortOrder: 1 }));
        store.projects.create(makeProjectInput({ id: 'p2', name: 'Alpha', sortOrder: 1 }));
        store.projects.create(makeProjectInput({ id: 'p4', name: 'same', sortOrder: 1 }));
        store.projects.create(makeProjectInput({ id: 'p1', name: 'Zed', sortOrder: 0 }));

        expect(store.projects.list().map((p) => p.id)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
      });

      it('update persists a patch, update of an unknown id throws, and delete is idempotent', () => {
        store.projects.create(makeProjectInput({ id: 'proj-a' }));

        // A bare workspaceRoot (the shape before locations) is kept as a folder on this machine.
        const updated = store.projects.update('proj-a', { name: 'Renamed', workspaceRoot: '/ws', sortOrder: 3 });

        const workspace = { kind: 'machine', nodeId: store.nodes.self().id, root: '/ws' };
        expect(updated).toMatchObject({ name: 'Renamed', workspace, sortOrder: 3 });
        expect(updated).not.toHaveProperty('workspaceRoot');
        expect(store.projects.get('proj-a')).toMatchObject({ name: 'Renamed', workspace, sortOrder: 3 });
        expect(() => store.projects.update('does-not-exist', { name: 'x' })).toThrow(Error);
        store.projects.delete('proj-a');
        expect(store.projects.get('proj-a')).toBeNull();
        expect(() => store.projects.delete('proj-a')).not.toThrow();
      });

      it('parentId defaults to null, round-trips, and may name a project that is not here (no foreign key)', () => {
        expect(store.projects.create(makeProjectInput({ id: 'top' })).parentId).toBeNull();
        expect(store.projects.create(makeProjectInput({ id: 'child', parentId: 'top' })).parentId).toBe('top');
        expect(store.projects.get('child')?.parentId).toBe('top');
        // A synced sub-project can arrive before its parent.
        expect(store.projects.create(makeProjectInput({ id: 'early', parentId: 'not-yet' })).parentId).toBe('not-yet');
        expect(store.projects.update('child', { parentId: null }).parentId).toBeNull();
      });

      it("deleting a project makes its sub-projects top level and leaves other projects' alone", () => {
        store.projects.create(makeProjectInput({ id: 'top' }));
        store.projects.create(makeProjectInput({ id: 'other' }));
        store.projects.create(makeProjectInput({ id: 'child', parentId: 'top' }));
        store.projects.create(makeProjectInput({ id: 'cousin', parentId: 'other' }));

        store.projects.delete('top');

        expect(store.projects.get('child')?.parentId).toBeNull();
        expect(store.projects.get('cousin')?.parentId).toBe('other');
      });

      it('description and instructions default to empty and round-trip through create and update', () => {
        expect(store.projects.create(makeProjectInput({ id: 'proj-a' }))).toMatchObject({ description: '', instructions: '' });

        store.projects.create(makeProjectInput({ id: 'proj-b', description: 'A workbench', instructions: 'British English.\nBe brief.' }));
        expect(store.projects.get('proj-b')).toMatchObject({ description: 'A workbench', instructions: 'British English.\nBe brief.' });

        store.projects.update('proj-b', { instructions: 'Be terse.' });
        expect(store.projects.get('proj-b')).toMatchObject({ description: 'A workbench', instructions: 'Be terse.' });
        expect(store.projects.list().find((p) => p.id === 'proj-b')).toMatchObject({ instructions: 'Be terse.' });
      });

      it('chats: projectId defaults to null and round-trips through create, update and list', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.projects.create(makeProjectInput({ id: 'proj-a' }));

        expect(store.chats.create(makeChatInput({ id: 'chat-a', profileId })).projectId).toBeNull();
        expect(store.chats.get('chat-a')!.projectId).toBeNull();
        store.chats.create(makeChatInput({ id: 'chat-b', profileId, projectId: 'proj-a' }));
        expect(store.chats.get('chat-b')!.projectId).toBe('proj-a');

        store.chats.update('chat-a', { projectId: 'proj-a' });
        expect(store.chats.list().filter((c) => c.projectId === 'proj-a').map((c) => c.id).sort()).toEqual(['chat-a', 'chat-b']);
        store.chats.update('chat-b', { projectId: null });
        expect(store.chats.get('chat-b')!.projectId).toBeNull();
      });

      it('deleting a project moves its chats to no project and keeps them, folder and all', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.projects.create(makeProjectInput({ id: 'proj-a' }));
        store.projects.create(makeProjectInput({ id: 'proj-b' }));
        store.chats.create(makeChatInput({ id: 'chat-a', profileId, projectId: 'proj-a', workspace: { kind: 'machine', nodeId: 'pc', root: '/ws' } }));
        store.chats.create(makeChatInput({ id: 'chat-b', profileId, projectId: 'proj-b' }));

        store.projects.delete('proj-a');

        expect(store.chats.get('chat-a')).toMatchObject({ projectId: null, workspace: { kind: 'machine', root: '/ws' } });
        expect(store.chats.get('chat-b')!.projectId).toBe('proj-b');
      });

      it("deleting a profile clears it as a project's default profile", () => {
        const { profileId } = seedProfile(store, 'profile-a');
        const { profileId: otherId } = seedProfile(store, 'profile-b');
        store.projects.create(makeProjectInput({ id: 'proj-a', defaultProfileId: profileId }));
        store.projects.create(makeProjectInput({ id: 'proj-b', defaultProfileId: otherId }));

        store.profiles.delete(profileId);

        expect(store.projects.get('proj-a')!.defaultProfileId).toBeNull();
        expect(store.projects.get('proj-b')!.defaultProfileId).toBe(otherId);
      });
    });

    describe('nodes and locations', () => {
      it('this machine has one stable id, and a rename persists', () => {
        const self = store.nodes.self();
        expect(self.id).toEqual(expect.any(String));
        expect(self.id.length).toBeGreaterThan(0);
        expect(store.nodes.rename('Laptop')).toEqual({ id: self.id, name: 'Laptop' });
        expect(store.nodes.self()).toEqual({ id: self.id, name: 'Laptop' });
      });

      it('location CRUD, listed by name', () => {
        store.locations.create({ id: 'loc-b', name: 'Nextcloud' });
        store.locations.create({ id: 'loc-a', name: 'Git' });
        expect(store.locations.list().map((l) => l.id)).toEqual(['loc-a', 'loc-b']);
        expect(store.locations.get('loc-a')).toEqual({ id: 'loc-a', name: 'Git' });
        expect(store.locations.get('nope')).toBeNull();
        expect(store.locations.update('loc-a', { name: 'Code' })).toEqual({ id: 'loc-a', name: 'Code' });
        expect(() => store.locations.update('nope', { name: 'x' })).toThrow(Error);
        // A chat prefix is kept by a rename and removed with null.
        expect(store.locations.update('loc-a', { chatPrefix: '/' })).toEqual({ id: 'loc-a', name: 'Code', chatPrefix: '/' });
        expect(store.locations.update('loc-a', { name: 'Work' })).toEqual({ id: 'loc-a', name: 'Work', chatPrefix: '/' });
        expect(store.locations.get('loc-a')).toEqual({ id: 'loc-a', name: 'Work', chatPrefix: '/' });
        expect(store.locations.update('loc-a', { chatPrefix: null })).toEqual({ id: 'loc-a', name: 'Work' });
        expect(store.locations.get('loc-a')).toEqual({ id: 'loc-a', name: 'Work' });
        store.locations.delete('loc-a');
        expect(store.locations.get('loc-a')).toBeNull();
        expect(() => store.locations.delete('loc-a')).not.toThrow();
      });

      it('one path per location per machine: setPath replaces it, and the path queries filter by location and machine', () => {
        store.locations.create({ id: 'nc', name: 'Nextcloud' });
        store.locations.create({ id: 'git', name: 'Git' });
        store.locations.setPath({ locationId: 'nc', nodeId: 'pc', path: 'E:\\Nextcloud' });
        store.locations.setPath({ locationId: 'nc', nodeId: 'laptop', path: 'C:\\Users\\Alex\\Nextcloud' });
        store.locations.setPath({ locationId: 'git', nodeId: 'pc', path: 'E:\\Git' });
        expect(store.locations.setPath({ locationId: 'nc', nodeId: 'pc', path: 'D:\\Nextcloud' })).toEqual({ locationId: 'nc', nodeId: 'pc', path: 'D:\\Nextcloud' });

        const sorted = (rows: { locationId: string; nodeId: string }[]) => rows.map((r) => `${r.locationId}@${r.nodeId}`).sort();
        expect(sorted(store.locations.allPaths())).toEqual(['git@pc', 'nc@laptop', 'nc@pc']);
        expect(store.locations.paths('nc').find((p) => p.nodeId === 'pc')!.path).toBe('D:\\Nextcloud');
        expect(sorted(store.locations.paths('nc'))).toEqual(['nc@laptop', 'nc@pc']);
        expect(sorted(store.locations.pathsForNode('pc'))).toEqual(['git@pc', 'nc@pc']);

        store.locations.deletePath('nc', 'pc');
        expect(sorted(store.locations.allPaths())).toEqual(['git@pc', 'nc@laptop']);
        expect(() => store.locations.deletePath('nc', 'pc')).not.toThrow();
        expect(() => store.locations.setPath({ locationId: 'nope', nodeId: 'pc', path: '/x' })).toThrow();
      });

      it("a chat's folder and machine round-trip; runsOn defaults to this machine; a bare workspaceRoot becomes a folder on it", () => {
        const { profileId } = seedProfile(store, 'profile-a');
        const self = store.nodes.self().id;
        store.locations.create({ id: 'nc', name: 'Nextcloud' });

        const loc = { kind: 'location' as const, locationId: 'nc', subpath: 'phd/notes' };
        const a = store.chats.create(makeChatInput({ id: 'chat-a', profileId, workspace: loc }));
        expect(a).toMatchObject({ workspace: loc, runsOn: self });
        expect(store.chats.get('chat-a')).toMatchObject({ workspace: loc, runsOn: self });

        const machine = { kind: 'machine' as const, nodeId: 'other-node', root: 'E:\\Git' };
        store.chats.create(makeChatInput({ id: 'chat-b', profileId, workspace: machine, runsOn: 'other-node' }));
        expect(store.chats.get('chat-b')).toMatchObject({ workspace: machine, runsOn: 'other-node' });

        const { workspace: _w, ...legacy } = makeChatInput({ id: 'chat-c', profileId });
        store.chats.create({ ...legacy, workspaceRoot: '/ws' });
        const c = store.chats.get('chat-c')!;
        expect(c.workspace).toEqual({ kind: 'machine', nodeId: self, root: '/ws' });
        expect(c).not.toHaveProperty('workspaceRoot');
        expect(c).not.toHaveProperty('workspaceStatus');

        store.chats.update('chat-c', { workspaceRoot: null });
        expect(store.chats.get('chat-c')!.workspace).toBeNull();
        store.chats.update('chat-a', { workspace: machine, runsOn: 'other-node' });
        expect(store.chats.get('chat-a')).toMatchObject({ workspace: machine, runsOn: 'other-node' });
        store.chats.update('chat-a', { workspace: null });
        expect(store.chats.list().find((x) => x.id === 'chat-a')!.workspace).toBeNull();
      });

      it("deleting a location removes its paths and clears the folder of its chats and projects, keeping them", () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.locations.create({ id: 'nc', name: 'Nextcloud' });
        store.locations.setPath({ locationId: 'nc', nodeId: 'pc', path: '/nc' });
        const loc = { kind: 'location' as const, locationId: 'nc', subpath: 'a' };
        store.chats.create(makeChatInput({ id: 'chat-a', profileId, workspace: loc }));
        store.chats.create(makeChatInput({ id: 'chat-b', profileId, workspaceRoot: '/elsewhere', workspace: undefined }));
        store.projects.create({ id: 'proj-a', name: 'P', workspace: loc, defaultProfileId: null });

        store.locations.delete('nc');

        expect(store.locations.allPaths()).toEqual([]);
        expect(store.chats.get('chat-a')!.workspace).toBeNull();
        expect(store.chats.get('chat-b')!.workspace).toMatchObject({ kind: 'machine', root: '/elsewhere' });
        expect(store.projects.get('proj-a')!.workspace).toBeNull();
      });

      it('latestId is the newest message in a chat, by time then id, or null when it has none', () => {
        const chatId = seedChat(store, 'chat-a').chat.id;
        expect(store.messages.latestId(chatId)).toBeNull();
        store.messages.create(makeMessageInput({ id: 'm1', chatId, createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'm3', chatId, parentId: 'm1', createdAt: 20 }));
        store.messages.create(makeMessageInput({ id: 'm2', chatId, parentId: 'm1', createdAt: 20 }));
        expect(store.messages.latestId(chatId)).toBe('m3');
        expect(store.messages.latestId('no-such-chat')).toBeNull();
      });

      it("outline lists a chat's messages oldest first, by time then id, as id, parent and role", () => {
        const chatId = seedChat(store, 'chat-a').chat.id;
        const otherId = seedChat(store, 'chat-b').chat.id;
        expect(store.messages.outline(chatId)).toEqual([]);
        store.messages.create(makeMessageInput({ id: 'm1', chatId, role: 'user', createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'm3', chatId, parentId: 'm1', role: 'assistant', createdAt: 20 }));
        store.messages.create(makeMessageInput({ id: 'm2', chatId, parentId: 'm1', role: 'assistant', createdAt: 20 }));
        store.messages.create(makeMessageInput({ id: 'x1', chatId: otherId, role: 'user', createdAt: 5 }));
        expect(store.messages.outline(chatId)).toEqual([
          { id: 'm1', parentId: null, role: 'user' },
          { id: 'm2', parentId: 'm1', role: 'assistant' },
          { id: 'm3', parentId: 'm1', role: 'assistant' },
        ]);
      });

      it('originsFrom lists a message and all under it, oldest first, by time then id, with who wrote each and no content', () => {
        const chatId = seedChat(store, 'chat-a').chat.id;
        const producedBy = { profileId: 'p', profileName: 'P', connectionId: 'c', modelId: 'm', regenerated: true };
        expect(store.messages.originsFrom('no-such-message')).toEqual([]);
        store.messages.create(makeMessageInput({ id: 'm0', chatId, role: 'user', createdAt: 5 }));
        store.messages.create(makeMessageInput({ id: 'm1', chatId, parentId: 'm0', role: 'user', createdAt: 10, producedBy: null }));
        store.messages.create(makeMessageInput({ id: 'x1', chatId, parentId: 'm0', role: 'user', createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'm3', chatId, parentId: 'm1', role: 'assistant', createdAt: 20, producedBy, keptAt: 25 }));
        store.messages.create(makeMessageInput({ id: 'm2', chatId, parentId: 'm1', role: 'assistant', createdAt: 20, producedBy: null, engineMeta: { engine: 'claude_code', sessionId: 's', backend: 'claude', cwd: '/w', tools: ['Bash'], mcpServers: [] } }));
        store.messages.create(makeMessageInput({ id: 'm4', chatId, parentId: 'm3', role: 'user', createdAt: 30, producedBy: null }));
        expect(store.messages.originsFrom('m1')).toEqual([
          { id: 'm1', parentId: 'm0', role: 'user', producedBy: null, createdAt: 10 },
          { id: 'm2', parentId: 'm1', role: 'assistant', producedBy: null, createdAt: 20, engineMeta: { engine: 'claude_code' } },
          { id: 'm3', parentId: 'm1', role: 'assistant', producedBy, createdAt: 20, keptAt: 25 },
          { id: 'm4', parentId: 'm3', role: 'user', producedBy: null, createdAt: 30 },
        ]);
      });

      it("pathIds gives the ids of a message's path, root first, and none for an unknown id", () => {
        const chatId = seedChat(store, 'chat-a').chat.id;
        store.messages.create(makeMessageInput({ id: 'm1', chatId, role: 'user' }));
        store.messages.create(makeMessageInput({ id: 'm2', chatId, parentId: 'm1', role: 'assistant' }));
        store.messages.create(makeMessageInput({ id: 'm3', chatId, parentId: 'm1', role: 'assistant' }));
        store.messages.create(makeMessageInput({ id: 'm4', chatId, parentId: 'm3', role: 'user' }));
        expect(store.messages.pathIds('m4')).toEqual(['m1', 'm3', 'm4']);
        expect(store.messages.pathIds('m4')).toEqual(store.messages.pathToRoot('m4').map((m) => m.id));
        expect(store.messages.pathIds('no-such-message')).toEqual([]);
      });

      it("chatTree lists a chat's messages whole, oldest first, by time then id", () => {
        const chatId = seedChat(store, 'chat-a').chat.id;
        const otherId = seedChat(store, 'chat-b').chat.id;
        expect(store.messages.chatTree(chatId)).toEqual([]);
        store.messages.create(makeMessageInput({ id: 'm1', chatId, role: 'user', createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'm3', chatId, parentId: 'm1', role: 'assistant', createdAt: 20, parts: [{ type: 'text', text: 'three' }], keptAt: 25 }));
        store.messages.create(makeMessageInput({ id: 'm2', chatId, parentId: 'm1', role: 'assistant', createdAt: 20, status: 'streaming' }));
        store.messages.create(makeMessageInput({ id: 'x1', chatId: otherId, role: 'user', createdAt: 5 }));
        const tree = store.messages.chatTree(chatId);
        expect(tree.map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
        // Each as `get` gives it.
        expect(tree).toEqual(['m1', 'm2', 'm3'].map((id) => store.messages.get(id)));
        expect(store.messages.chatTree('no-such-chat')).toEqual([]);
      });

      it('a message records the machine that wrote it, defaulting to this one', () => {
        const chatId = seedChat(store, 'chat-a').chat.id;
        const self = store.nodes.self().id;
        expect(store.messages.create(makeMessageInput({ id: 'm1', chatId })).originNode).toBe(self);
        store.messages.create(makeMessageInput({ id: 'm2', chatId, parentId: 'm1', originNode: 'laptop' }));
        expect(store.messages.get('m1')!.originNode).toBe(self);
        expect(store.messages.pathToRoot('m2').map((m) => m.originNode)).toEqual([self, 'laptop']);
      });
    });

    describe('chats: project pin', () => {
      function addProject(id: string): void {
        store.projects.create({ id, name: id, workspaceRoot: null, defaultProfileId: null });
      }

      it('projectPinned defaults to false and round-trips through create, update and list', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        addProject('proj-a');
        expect(store.chats.create(makeChatInput({ id: 'chat-a', profileId, projectId: 'proj-a' })).projectPinned).toBe(false);
        store.chats.update('chat-a', { projectPinned: true });
        expect(store.chats.get('chat-a')!.projectPinned).toBe(true);
        expect(store.chats.list().find((c) => c.id === 'chat-a')!.projectPinned).toBe(true);
        store.chats.create(makeChatInput({ id: 'chat-b', profileId, projectId: 'proj-a', projectPinned: true }));
        expect(store.chats.get('chat-b')!.projectPinned).toBe(true);
      });

      it('moving a chat to another project clears projectPinned, unless the same update sets it; other updates keep it', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        addProject('proj-a');
        addProject('proj-b');
        store.chats.create(makeChatInput({ id: 'chat-a', profileId, projectId: 'proj-a' }));
        store.chats.update('chat-a', { projectPinned: true });
        store.chats.update('chat-a', { title: 'Renamed' });
        expect(store.chats.get('chat-a')!.projectPinned).toBe(true);

        store.chats.update('chat-a', { projectId: 'proj-b' });
        expect(store.chats.get('chat-a')!.projectPinned).toBe(false);

        store.chats.update('chat-a', { projectId: 'proj-a', projectPinned: true });
        expect(store.chats.get('chat-a')!.projectPinned).toBe(true);

        store.chats.update('chat-a', { projectId: null });
        expect(store.chats.get('chat-a')!.projectPinned).toBe(false);
      });
    });

    describe('chats: dealtWithAt', () => {
      it('defaults to null and round-trips through update, get and list', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        expect(store.chats.create(makeChatInput({ id: 'chat-a', profileId })).dealtWithAt ?? null).toBeNull();
        store.chats.update('chat-a', { dealtWithAt: 1234 });
        expect(store.chats.get('chat-a')!.dealtWithAt).toBe(1234);
        expect(store.chats.list().find((c) => c.id === 'chat-a')!.dealtWithAt).toBe(1234);
        store.chats.update('chat-a', { dealtWithAt: null });
        expect(store.chats.get('chat-a')!.dealtWithAt ?? null).toBeNull();
      });
    });

    describe('chats: notes', () => {
      it('defaults to null and round-trips through update, get and list', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        expect(store.chats.create(makeChatInput({ id: 'chat-a', profileId })).notes ?? null).toBeNull();
        store.chats.update('chat-a', { notes: 'waiting on the supplier\nthen resend' });
        expect(store.chats.get('chat-a')!.notes).toBe('waiting on the supplier\nthen resend');
        expect(store.chats.list().find((c) => c.id === 'chat-a')!.notes).toBe('waiting on the supplier\nthen resend');
        store.chats.update('chat-a', { notes: null });
        expect(store.chats.get('chat-a')!.notes ?? null).toBeNull();
      });
    });

    describe('chats: claude account', () => {
      it('defaults to no account and no auto-switch, and round-trips through update, get and list', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        const created = store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
        expect(created.claudeAccount).toBeNull();
        expect(created.accountAutoSwitch).toBe(false);
        store.chats.update('chat-a', { claudeAccount: 'vh', accountAutoSwitch: true });
        expect(store.chats.get('chat-a')!.claudeAccount).toBe('vh');
        expect(store.chats.get('chat-a')!.accountAutoSwitch).toBe(true);
        expect(store.chats.list().find((c) => c.id === 'chat-a')!.claudeAccount).toBe('vh');
        store.chats.update('chat-a', { claudeAccount: null, accountAutoSwitch: false });
        expect(store.chats.get('chat-a')!.claudeAccount).toBeNull();
        expect(store.chats.get('chat-a')!.accountAutoSwitch).toBe(false);
      });
    });

    describe('messages: heads', () => {
      it("returns each chat's head role, status and time, omitting archived chats and chats with no head", () => {
        const { profileId } = seedProfile(store, 'profile-a');
        for (const id of ['chat-a', 'chat-b', 'chat-c', 'chat-d']) store.chats.create(makeChatInput({ id, profileId }));
        store.messages.create(makeMessageInput({ id: 'a1', chatId: 'chat-a', role: 'user', createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'a2', chatId: 'chat-a', parentId: 'a1', role: 'assistant', status: 'error', createdAt: 20 }));
        store.messages.create(makeMessageInput({ id: 'b1', chatId: 'chat-b', role: 'user', createdAt: 30 }));
        store.messages.create(makeMessageInput({ id: 'c1', chatId: 'chat-c', role: 'user', createdAt: 40 }));
        store.chats.update('chat-a', { headMessageId: 'a2' });
        store.chats.update('chat-b', { headMessageId: 'b1' });
        store.chats.update('chat-c', { headMessageId: 'c1', archivedAt: 50 });
        const heads = store.messages.heads().sort((x, y) => (x.chatId < y.chatId ? -1 : 1));
        expect(heads).toEqual([
          { chatId: 'chat-a', role: 'assistant', status: 'error', createdAt: 20 },
          { chatId: 'chat-b', role: 'user', status: 'complete', createdAt: 30 },
        ]);
      });

      it('narrows to one chat when given its id, and gives nothing for an archived one', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
        store.chats.create(makeChatInput({ id: 'chat-b', profileId }));
        store.messages.create(makeMessageInput({ id: 'a1', chatId: 'chat-a', role: 'user', createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'b1', chatId: 'chat-b', role: 'user', createdAt: 20 }));
        store.chats.update('chat-a', { headMessageId: 'a1' });
        store.chats.update('chat-b', { headMessageId: 'b1' });
        expect(store.messages.heads('chat-b')).toEqual([{ chatId: 'chat-b', role: 'user', status: 'complete', createdAt: 20 }]);
        store.chats.update('chat-b', { archivedAt: 30 });
        expect(store.messages.heads('chat-b')).toEqual([]);
      });

      it('takes the reply, not the message it answers, when both were made in the same millisecond', () => {
        // The head stays on the user's message after a send, and a fast reply can share its time. Ids are random, so
        // the larger id is as often the question as the reply: the chat's row then showed nothing of the reply.
        const { profileId } = seedProfile(store, 'profile-a');
        store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
        store.messages.create(makeMessageInput({ id: 'z-question', chatId: 'chat-a', role: 'user', createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'a-reply', chatId: 'chat-a', parentId: 'z-question', role: 'assistant', status: 'complete', createdAt: 10 }));
        store.chats.update('chat-a', { headMessageId: 'z-question' });
        expect(store.messages.heads('chat-a')).toEqual([{ chatId: 'chat-a', role: 'assistant', status: 'complete', createdAt: 10 }]);
      });

      it('says when the reply a chat stopped on asks the user something, and only then', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
        store.chats.create(makeChatInput({ id: 'chat-b', profileId }));
        store.messages.create(makeMessageInput({ id: 'a1', chatId: 'chat-a', role: 'assistant', status: 'complete', parts: [{ type: 'text', text: 'Which one do you want?' }], createdAt: 20 }));
        store.messages.create(makeMessageInput({ id: 'b1', chatId: 'chat-b', role: 'assistant', status: 'complete', parts: [{ type: 'text', text: 'All done.' }], createdAt: 20 }));
        store.chats.update('chat-a', { headMessageId: 'a1' });
        store.chats.update('chat-b', { headMessageId: 'b1' });
        expect(store.messages.heads('chat-a')).toEqual([{ chatId: 'chat-a', role: 'assistant', status: 'complete', createdAt: 20, asks: true }]);
        expect(store.messages.heads('chat-b')).toEqual([{ chatId: 'chat-b', role: 'assistant', status: 'complete', createdAt: 20 }]);
      });

      it("carries the agent's status from the reply's set_chat_status call, and only for that reply", () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
        const statusParts: Part[] = [
          { type: 'tool-call', id: 't1', name: 'set_chat_status', args: { done: false, left: ['a'] } },
          { type: 'tool-result', id: 't1', name: 'set_chat_status', result: 'Status set: 1 left.', isError: false },
          { type: 'text', text: 'One thing left.' },
        ];
        store.messages.create(makeMessageInput({ id: 'u1', chatId: 'chat-a', role: 'user', createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'a1', chatId: 'chat-a', parentId: 'u1', role: 'assistant', status: 'complete', parts: statusParts, createdAt: 20 }));
        store.chats.update('chat-a', { headMessageId: 'a1' });
        expect(store.messages.heads('chat-a')).toEqual([{ chatId: 'chat-a', role: 'assistant', status: 'complete', createdAt: 20, agentStatus: { done: false, left: [{ text: 'a' }] } }]);
        // The user answers and the next reply doesn't set it: the old status no longer counts.
        store.messages.create(makeMessageInput({ id: 'u2', chatId: 'chat-a', parentId: 'a1', role: 'user', createdAt: 30 }));
        store.messages.create(makeMessageInput({ id: 'a2', chatId: 'chat-a', parentId: 'u2', role: 'assistant', status: 'complete', parts: [{ type: 'text', text: 'Done that.' }], createdAt: 40 }));
        store.chats.update('chat-a', { headMessageId: 'a2' });
        expect(store.messages.heads('chat-a')).toEqual([{ chatId: 'chat-a', role: 'assistant', status: 'complete', createdAt: 40 }]);
      });

      it("gives no agent status from a helper's call inside its subagent part, and takes the reply's own last call", () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
        store.chats.create(makeChatInput({ id: 'chat-b', profileId }));
        const helperParts: Part[] = [
          { type: 'tool-call', id: 'h1', name: 'set_chat_status', args: { done: true } },
          { type: 'tool-result', id: 'h1', name: 'set_chat_status', result: 'Status set: done.', isError: false },
        ];
        const helper: Part = { type: 'subagent', callId: 'sa', label: 'helper', prompt: 'p', profileId, profileName: 'P', modelId: 'm', status: 'complete', parts: helperParts };
        store.messages.create(makeMessageInput({ id: 'a1', chatId: 'chat-a', role: 'assistant', status: 'complete', parts: [helper, { type: 'text', text: 'ok' }], createdAt: 20 }));
        store.messages.create(makeMessageInput({ id: 'b1', chatId: 'chat-b', role: 'assistant', status: 'complete', createdAt: 20, parts: [
          { type: 'tool-call', id: 't1', name: 'set_chat_status', args: { done: false, left: ['a'] } },
          { type: 'tool-result', id: 't1', name: 'set_chat_status', result: 'Status set: 1 left.', isError: false },
          { type: 'text', text: 'and then' },
          { type: 'tool-call', id: 't2', name: 'set_chat_status', args: { done: true } },
          { type: 'tool-result', id: 't2', name: 'set_chat_status', result: 'Status set: done.', isError: false },
        ] }));
        store.chats.update('chat-a', { headMessageId: 'a1' });
        store.chats.update('chat-b', { headMessageId: 'b1' });
        expect(store.messages.heads('chat-a')[0]).not.toHaveProperty('agentStatus');
        expect(store.messages.heads('chat-b')[0]?.agentStatus).toEqual({ done: true, left: [] });
      });

      it('gives no agent status for a reply that failed or is still being written', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
        store.chats.create(makeChatInput({ id: 'chat-b', profileId }));
        const statusParts: Part[] = [
          { type: 'tool-call', id: 't1', name: 'set_chat_status', args: { done: true } },
          { type: 'tool-result', id: 't1', name: 'set_chat_status', result: 'Status set: done.', isError: false },
        ];
        store.messages.create(makeMessageInput({ id: 'a1', chatId: 'chat-a', role: 'assistant', status: 'error', parts: statusParts, createdAt: 20 }));
        store.messages.create(makeMessageInput({ id: 'b1', chatId: 'chat-b', role: 'assistant', status: 'streaming', parts: statusParts, createdAt: 20 }));
        store.chats.update('chat-a', { headMessageId: 'a1' });
        store.chats.update('chat-b', { headMessageId: 'b1' });
        expect(store.messages.heads('chat-a')[0]).not.toHaveProperty('agentStatus');
        expect(store.messages.heads('chat-b')[0]).not.toHaveProperty('agentStatus');
      });

      it('follows a user head to the completed reply below it', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
        store.messages.create(makeMessageInput({ id: 'u1', chatId: 'chat-a', role: 'user', createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'a1', chatId: 'chat-a', parentId: 'u1', role: 'assistant', status: 'complete', createdAt: 20 }));
        store.chats.update('chat-a', { headMessageId: 'u1' });
        expect(store.messages.heads()).toEqual([{ chatId: 'chat-a', role: 'assistant', status: 'complete', createdAt: 20 }]);
      });

      it('gives a reply still streaming below the head', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
        store.messages.create(makeMessageInput({ id: 'u1', chatId: 'chat-a', role: 'user', createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'a1', chatId: 'chat-a', parentId: 'u1', role: 'assistant', status: 'streaming', createdAt: 20 }));
        store.chats.update('chat-a', { headMessageId: 'u1' });
        expect(store.messages.heads()).toEqual([{ chatId: 'chat-a', role: 'assistant', status: 'streaming', createdAt: 20 }]);
      });

      it('gives the newer of two replies to the head (a compare set)', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
        store.messages.create(makeMessageInput({ id: 'u1', chatId: 'chat-a', role: 'user', createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'a-new', chatId: 'chat-a', parentId: 'u1', role: 'assistant', status: 'error', createdAt: 40 }));
        store.messages.create(makeMessageInput({ id: 'a-old', chatId: 'chat-a', parentId: 'u1', role: 'assistant', status: 'complete', createdAt: 30 }));
        store.chats.update('chat-a', { headMessageId: 'u1' });
        expect(store.messages.heads()).toEqual([{ chatId: 'chat-a', role: 'assistant', status: 'error', createdAt: 40 }]);
      });

      it('walks below the head to a deeper descendant, and breaks a time tie by id', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
        store.messages.create(makeMessageInput({ id: 'u1', chatId: 'chat-a', role: 'user', createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'a1', chatId: 'chat-a', parentId: 'u1', role: 'assistant', createdAt: 20 }));
        store.messages.create(makeMessageInput({ id: 'u2', chatId: 'chat-a', parentId: 'a1', role: 'user', createdAt: 30 }));
        store.messages.create(makeMessageInput({ id: 'z2', chatId: 'chat-a', parentId: 'u2', role: 'assistant', status: 'error', createdAt: 30 }));
        store.chats.update('chat-a', { headMessageId: 'u1' });
        // u2 and z2 share a time; the larger id wins.
        expect(store.messages.heads()).toEqual([{ chatId: 'chat-a', role: 'assistant', status: 'error', createdAt: 30 }]);
      });

      it('says when the reply at the tip stopped: set as it leaves streaming, cleared when it streams again (a retry)', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
        store.messages.create(makeMessageInput({ id: 'u1', chatId: 'chat-a', role: 'user', createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'a1', chatId: 'chat-a', parentId: 'u1', role: 'assistant', status: 'streaming', createdAt: 20 }));
        store.chats.update('chat-a', { headMessageId: 'u1' });
        expect(store.messages.heads()[0]).not.toHaveProperty('finishedAt');

        const before = Date.now();
        store.messages.updateStatus('a1', 'error', { kind: 'transient', message: 'boom', retryable: true });
        const failedAt = store.messages.heads()[0]!.finishedAt!;
        expect(failedAt).toBeGreaterThanOrEqual(before);
        expect(failedAt).toBeLessThanOrEqual(Date.now());

        store.messages.updateStatus('a1', 'streaming');
        expect(store.messages.heads()[0]).not.toHaveProperty('finishedAt');
        store.messages.updateStatus('a1', 'complete');
        expect(store.messages.heads()[0]!.finishedAt).toBeGreaterThanOrEqual(failedAt);
        expect(store.messages.heads('chat-a')).toEqual([{ chatId: 'chat-a', role: 'assistant', status: 'complete', createdAt: 20, finishedAt: store.messages.heads()[0]!.finishedAt }]);
      });

      it('can be a user message when a follow-up below the head is the newest', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
        store.messages.create(makeMessageInput({ id: 'u1', chatId: 'chat-a', role: 'user', createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'a1', chatId: 'chat-a', parentId: 'u1', role: 'assistant', createdAt: 20 }));
        store.messages.create(makeMessageInput({ id: 'u2', chatId: 'chat-a', parentId: 'a1', role: 'user', createdAt: 30 }));
        store.chats.update('chat-a', { headMessageId: 'a1' });
        expect(store.messages.heads()).toEqual([{ chatId: 'chat-a', role: 'user', status: 'complete', createdAt: 30 }]);
      });
    });

    describe('chats: unread', () => {
      it('unread defaults to false and round-trips through update and list', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        expect(store.chats.create(makeChatInput({ id: 'chat-a', profileId })).unread).toBe(false);
        store.chats.update('chat-a', { unread: true });
        expect(store.chats.get('chat-a')!.unread).toBe(true);
        expect(store.chats.list().find((c) => c.id === 'chat-a')!.unread).toBe(true);
        store.chats.update('chat-a', { unread: false });
        expect(store.chats.get('chat-a')!.unread).toBe(false);
      });
    });

    describe('chats: memory fields', () => {
      function addProject(id: string): void {
        store.projects.create({ id, name: id, workspaceRoot: null, defaultProfileId: null });
      }

      it('memoryCursor defaults to null and memoryExcluded to false; both round-trip through create, update and list', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        const created = store.chats.create(makeChatInput({ id: 'chat-a', profileId }));
        expect(created).toMatchObject({ memoryCursor: null, memoryExcluded: false });
        expect(store.chats.get('chat-a')).toMatchObject({ memoryCursor: null, memoryExcluded: false });

        store.chats.update('chat-a', { memoryCursor: 'msg-9', memoryExcluded: true });
        expect(store.chats.get('chat-a')).toMatchObject({ memoryCursor: 'msg-9', memoryExcluded: true });
        expect(store.chats.list().find((c) => c.id === 'chat-a')).toMatchObject({ memoryCursor: 'msg-9', memoryExcluded: true });

        store.chats.create(makeChatInput({ id: 'chat-b', profileId, memoryExcluded: true }));
        expect(store.chats.get('chat-b')!.memoryExcluded).toBe(true);
      });

      it('moving a chat to another project, or out of one, resets its memory cursor; other updates keep it', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        addProject('proj-a');
        addProject('proj-b');
        store.chats.create(makeChatInput({ id: 'chat-a', profileId, projectId: 'proj-a' }));
        store.chats.update('chat-a', { memoryCursor: 'msg-1' });

        store.chats.update('chat-a', { title: 'Renamed', projectId: 'proj-a' });
        expect(store.chats.get('chat-a')!.memoryCursor).toBe('msg-1');

        expect(store.chats.update('chat-a', { projectId: 'proj-b' }).memoryCursor).toBeNull();
        expect(store.chats.get('chat-a')!.memoryCursor).toBeNull();

        store.chats.update('chat-a', { memoryCursor: 'msg-2' });
        store.chats.update('chat-a', { projectId: null });
        expect(store.chats.get('chat-a')!.memoryCursor).toBeNull();
      });

      it("deleting a project clears its chats' memory cursors and leaves other chats alone", () => {
        const { profileId } = seedProfile(store, 'profile-a');
        addProject('proj-a');
        addProject('proj-b');
        store.chats.create(makeChatInput({ id: 'chat-a', profileId, projectId: 'proj-a' }));
        store.chats.create(makeChatInput({ id: 'chat-b', profileId, projectId: 'proj-b' }));
        store.chats.update('chat-a', { memoryCursor: 'msg-a' });
        store.chats.update('chat-b', { memoryCursor: 'msg-b' });

        store.projects.delete('proj-a');

        expect(store.chats.get('chat-a')).toMatchObject({ projectId: null, memoryCursor: null });
        expect(store.chats.get('chat-b')!.memoryCursor).toBe('msg-b');
      });
    });

    describe('appNotes', () => {
      beforeEach(() => {
        store.apps.create({ id: 'app-a', name: 'A' });
        store.apps.create({ id: 'app-b', name: 'B' });
      });

      it('get is null until the first save; save keeps the notes and returns them', () => {
        expect(store.appNotes.get('app-a')).toBeNull();
        const saved = store.appNotes.save('app-a', '## Build\n- one', 'chat-x', 1000);
        expect(saved).toEqual({ appId: 'app-a', body: '## Build\n- one', updatedAt: 1000, sourceChatId: 'chat-x', mirroredAt: null });
        expect(store.appNotes.get('app-a')).toEqual(saved);
        expect(store.appNotes.get('app-b')).toBeNull();
        expect(store.appNotes.list().map((n) => n.appId)).toEqual(['app-a']);
      });

      it('refuses notes for an app that does not exist', () => {
        expect(() => store.appNotes.save('no-such-app', 'x', null, 1)).toThrow();
      });

      it('records a mirror, and a later save keeps it', () => {
        store.appNotes.save('app-a', 'one', null, 1000);
        store.appNotes.markMirrored('app-a', 1000);
        expect(store.appNotes.get('app-a')!.mirroredAt).toBe(1000);
        store.appNotes.save('app-a', 'two', null, 2000);
        expect(store.appNotes.get('app-a')).toMatchObject({ body: 'two', updatedAt: 2000, mirroredAt: 1000 });
      });

      it('every save adds a version, newest first, and keeps only the newest ones', () => {
        store.appNotes.save('app-a', 'first', null, 1000);
        store.appNotes.save('app-a', 'second', 'chat-x', 2000);
        store.appNotes.save('app-b', 'other', null, 1500);
        const versions = store.appNotes.versions('app-a');
        expect(versions.map((v) => [v.appId, v.body, v.createdAt, v.sourceChatId])).toEqual([
          ['app-a', 'second', 2000, 'chat-x'],
          ['app-a', 'first', 1000, null],
        ]);
        expect(store.appNotes.version(versions[1]!.id)).toEqual(versions[1]);
        expect(store.appNotes.version('nope')).toBeNull();
        for (let i = 0; i < APP_NOTES_VERSIONS_KEPT + 3; i++) store.appNotes.save('app-a', `body ${i}`, null, 5000);
        expect(store.appNotes.versions('app-a')).toHaveLength(APP_NOTES_VERSIONS_KEPT);
        expect(store.appNotes.versions('app-a')[0]!.body).toBe(`body ${APP_NOTES_VERSIONS_KEPT + 2}`);
      });

      it('goes with its app', () => {
        store.appNotes.save('app-a', 'one', null, 1000);
        store.apps.delete('app-a');
        expect(store.appNotes.get('app-a')).toBeNull();
        expect(store.appNotes.versions('app-a')).toEqual([]);
      });
    });

    describe('projectMemory', () => {
      beforeEach(() => {
        store.projects.create({ id: 'proj-a', name: 'A', workspaceRoot: null, defaultProfileId: null });
        store.projects.create({ id: 'proj-b', name: 'B', workspaceRoot: null, defaultProfileId: null });
      });

      it('get is null until the first save; save stores the note and returns it', () => {
        expect(store.projectMemory.get('proj-a')).toBeNull();

        const saved = store.projectMemory.save('proj-a', 'note one', 'user', null, 1000);
        expect(saved).toEqual({ projectId: 'proj-a', body: 'note one', updatedAt: 1000, updatedBy: 'user', sourceChatId: null });
        expect(store.projectMemory.get('proj-a')).toEqual(saved);

        store.projectMemory.save('proj-a', 'note two', 'summariser', 'chat-x', 2000);
        expect(store.projectMemory.get('proj-a')).toEqual({ projectId: 'proj-a', body: 'note two', updatedAt: 2000, updatedBy: 'summariser', sourceChatId: 'chat-x' });
        expect(store.projectMemory.get('proj-b')).toBeNull();
      });

      it('defaults the save time to now', () => {
        expectRecentTimestamp(store.projectMemory.save('proj-a', 'note', 'user', null).updatedAt);
      });

      it('every save adds a version; versions come newest first, per project, and version(id) returns one', () => {
        store.projectMemory.save('proj-a', 'first', 'user', null, 1000);
        store.projectMemory.save('proj-a', 'second', 'summariser', 'chat-x', 2000);
        store.projectMemory.save('proj-b', 'other', 'user', null, 1500);

        const versions = store.projectMemory.versions('proj-a');
        expect(versions.map((v) => [v.projectId, v.body, v.createdAt, v.createdBy, v.sourceChatId])).toEqual([
          ['proj-a', 'second', 2000, 'summariser', 'chat-x'],
          ['proj-a', 'first', 1000, 'user', null],
        ]);
        expect(store.projectMemory.version(versions[1]!.id)).toEqual(versions[1]);
        expect(store.projectMemory.version('does-not-exist')).toBeNull();
      });

      it(`keeps only the newest ${MEMORY_VERSIONS_KEPT} versions per project, even when they share a timestamp`, () => {
        for (let i = 0; i < MEMORY_VERSIONS_KEPT + 5; i++) store.projectMemory.save('proj-a', `body ${i}`, 'user', null, 5000);
        store.projectMemory.save('proj-b', 'other', 'user', null, 1);

        const versions = store.projectMemory.versions('proj-a');
        expect(versions).toHaveLength(MEMORY_VERSIONS_KEPT);
        expect(versions[0]!.body).toBe(`body ${MEMORY_VERSIONS_KEPT + 4}`);
        expect(versions.at(-1)!.body).toBe('body 5');
        expect(store.projectMemory.versions('proj-b')).toHaveLength(1);
      });

      it('deleting a project deletes its note and its versions', () => {
        store.projectMemory.save('proj-a', 'note', 'user', null, 1000);
        const versionId = store.projectMemory.versions('proj-a')[0]!.id;
        store.projectMemory.save('proj-b', 'kept', 'user', null, 1000);

        store.projects.delete('proj-a');

        expect(store.projectMemory.get('proj-a')).toBeNull();
        expect(store.projectMemory.versions('proj-a')).toEqual([]);
        expect(store.projectMemory.version(versionId)).toBeNull();
        expect(store.projectMemory.get('proj-b')!.body).toBe('kept');
      });

      it('saving for a project that does not exist throws', () => {
        expect(() => store.projectMemory.save('does-not-exist', 'note', 'user', null)).toThrow(Error);
        expect(store.projectMemory.get('does-not-exist')).toBeNull();
      });
    });

    describe('global memory', () => {
      it('starts empty: no About you and no note, neither ever saved', () => {
        expect(store.globalMemory.get()).toEqual({ about: '', aboutUpdatedAt: 0, note: '', noteUpdatedAt: 0, noteUpdatedBy: 'user', noteSourceChatId: null });
        expect(store.globalMemory.versions()).toEqual([]);
      });

      it('About you and the note save independently; only the note keeps versions', () => {
        store.globalMemory.saveAbout('British English.', 1000);
        store.globalMemory.saveNote('## Pinned\n- x', 'summariser', 'chat-1', 2000);
        expect(store.globalMemory.get()).toEqual({
          about: 'British English.',
          aboutUpdatedAt: 1000,
          note: '## Pinned\n- x',
          noteUpdatedAt: 2000,
          noteUpdatedBy: 'summariser',
          noteSourceChatId: 'chat-1',
        });

        store.globalMemory.saveAbout('Be brief.', 3000);
        expect(store.globalMemory.get()).toMatchObject({ about: 'Be brief.', aboutUpdatedAt: 3000, note: '## Pinned\n- x', noteUpdatedAt: 2000 });

        const versions = store.globalMemory.versions();
        expect(versions.map((v) => [v.body, v.createdBy, v.sourceChatId])).toEqual([['## Pinned\n- x', 'summariser', 'chat-1']]);
        expect(store.globalMemory.version(versions[0]!.id)).toEqual(versions[0]);
        expect(store.globalMemory.version('does-not-exist')).toBeNull();
      });

      it('keeps the newest 50 note versions, newest first', () => {
        for (let i = 0; i < 52; i++) store.globalMemory.saveNote(`note ${i}`, 'user', null, 1000 + i);
        const versions = store.globalMemory.versions();
        expect(versions).toHaveLength(50);
        expect(versions[0]!.body).toBe('note 51');
        expect(versions[49]!.body).toBe('note 2');
      });

      it("a chat's global memory cursor defaults to null, round-trips, and survives a move between projects", () => {
        const { profileId } = seedProfile(store, 'profile-a');
        store.projects.create({ id: 'proj-a', name: 'A', workspaceRoot: null, defaultProfileId: null });
        expect(store.chats.create(makeChatInput({ id: 'chat-a', profileId })).globalMemoryCursor).toBeNull();

        store.chats.update('chat-a', { globalMemoryCursor: 'msg-3', memoryCursor: 'msg-3' });
        store.chats.update('chat-a', { projectId: 'proj-a' });

        expect(store.chats.get('chat-a')).toMatchObject({ globalMemoryCursor: 'msg-3', memoryCursor: null });
        expect(store.chats.list().find((c) => c.id === 'chat-a')!.globalMemoryCursor).toBe('msg-3');
      });

      it('a profile uses global memory unless it is switched off', () => {
        const { profileId } = seedProfile(store, 'profile-a');
        expect(store.profiles.get(profileId)!.useGlobalMemory).toBe(true);
        store.profiles.update(profileId, { useGlobalMemory: false });
        expect(store.profiles.get(profileId)!.useGlobalMemory).toBe(false);
        expect(store.profiles.list().find((p) => p.id === profileId)!.useGlobalMemory).toBe(false);
      });
    });

    describe('settings', () => {
      it('starts with no memory model, stores one, ignores an empty patch, and clears it with null', () => {
        expect(store.settings.get()).toEqual({ ...DEFAULT_APP_SETTINGS, memoryProfileId: null });
        expect(store.settings.update({ memoryProfileId: 'profile-a' })).toEqual({ ...DEFAULT_APP_SETTINGS, memoryProfileId: 'profile-a' });
        expect(store.settings.get()).toEqual({ ...DEFAULT_APP_SETTINGS, memoryProfileId: 'profile-a' });
        expect(store.settings.update({})).toEqual({ ...DEFAULT_APP_SETTINGS, memoryProfileId: 'profile-a' });
        store.settings.update({ memoryProfileId: null });
        expect(store.settings.get()).toEqual({ ...DEFAULT_APP_SETTINGS, memoryProfileId: null });
      });
      it('reads "Let paired machines start and approve computer use" as off until it is set, and other changes never write it', () => {
        expect(store.settings.get().peerComputerControl).toBe(false);
        // A database whose other settings were changed (as an install from before the default changed has) still reads it off.
        store.settings.update({ githubEnabled: false, memoryProfileId: null });
        expect(store.settings.get().peerComputerControl).toBe(false);
        expect(store.settings.update({ peerComputerControl: true }).peerComputerControl).toBe(true);
        expect(store.settings.update({ peerComputerControl: false }).peerComputerControl).toBe(false);
        store.settings.update({ githubEnabled: true });
      });
      it("reads 'Let paired machines manage this machine's schedules' as off until it is set", () => {
        expect(store.settings.get().peerScheduleControl).toBe(false);
        store.settings.update({ githubEnabled: false, peerComputerControl: true });
        expect(store.settings.get().peerScheduleControl).toBe(false);
        expect(store.settings.update({ peerScheduleControl: true }).peerScheduleControl).toBe(true);
        expect(store.settings.update({ peerScheduleControl: false }).peerScheduleControl).toBe(false);
        store.settings.update({ githubEnabled: true, peerComputerControl: false });
      });
      it('keeps machine-local values beside the settings, out of get(), and refuses a settings key', () => {
        expect(store.settings.getValue('sandbox')).toBeNull();
        store.settings.setValue('sandbox', { state: 'ready', packages: ['ffmpeg'] });
        expect(store.settings.getValue('sandbox')).toEqual({ state: 'ready', packages: ['ffmpeg'] });
        expect(store.settings.get()).toEqual({ ...DEFAULT_APP_SETTINGS, memoryProfileId: null });
        store.settings.setValue('sandbox', null);
        expect(store.settings.getValue('sandbox')).toBeNull();
        expect(() => store.settings.setValue('memoryProfileId', 'x')).toThrow(/settings key/);
      });
    });

    it('attachments: create/get round-trip', () => {
      const { chat } = seedChat(store, 'chat-a');
      store.attachments.create(makeAttachment({ id: 'att-a', chatId: chat.id, filename: 'photo.png' }));
      expect(store.attachments.get('att-a')).toMatchObject({ id: 'att-a', chatId: chat.id, filename: 'photo.png' });
    });

    it('attachments: the message an attachment was sent with is set once', () => {
      const { chat } = seedChat(store, 'chat-a');
      store.messages.create(makeMessageInput({ id: 'msg-a', chatId: chat.id }));
      store.messages.create(makeMessageInput({ id: 'msg-b', chatId: chat.id }));
      store.attachments.create(makeAttachment({ id: 'att-a', chatId: chat.id }));

      store.attachments.update('att-a', { messageId: 'msg-a' });
      // Setting the same message again is not a change.
      store.attachments.update('att-a', { messageId: 'msg-a' });

      expect(() => store.attachments.update('att-a', { messageId: 'msg-b' })).toThrow(/already sent/);
      expect(() => store.attachments.update('att-a', { messageId: null })).toThrow(/already sent/);
      expect(store.attachments.get('att-a')!.messageId).toBe('msg-a');
    });

    describe('attachments: isReferenced / referencedShas', () => {
      it('isReferenced is false for a sha256 no row has', () => {
        expect(store.attachments.isReferenced('no-such-sha')).toBe(false);
      });

      it('isReferenced is true once a row has that sha256, and false again once it is deleted', () => {
        const { chat } = seedChat(store, 'chat-a');
        store.attachments.create(makeAttachment({ id: 'att-a', chatId: chat.id, sha256: 'sha-x' }));

        expect(store.attachments.isReferenced('sha-x')).toBe(true);

        store.attachments.delete('att-a');

        expect(store.attachments.isReferenced('sha-x')).toBe(false);
      });

      it('isReferenced stays true while a SECOND row (in a different chat) still shares the sha256, even after the first row is deleted', () => {
        const { chat: chatA } = seedChat(store, 'chat-a');
        const { chat: chatB } = seedChat(store, 'chat-b');
        store.attachments.create(makeAttachment({ id: 'att-a', chatId: chatA.id, sha256: 'shared-sha' }));
        store.attachments.create(makeAttachment({ id: 'att-b', chatId: chatB.id, sha256: 'shared-sha' }));

        store.attachments.delete('att-a');
        expect(store.attachments.isReferenced('shared-sha')).toBe(true);

        store.attachments.delete('att-b');
        expect(store.attachments.isReferenced('shared-sha')).toBe(false);
      });

      it('referencedShas returns every distinct sha256 across every chat, and updates as rows are deleted', () => {
        const { chat: chatA } = seedChat(store, 'chat-a');
        const { chat: chatB } = seedChat(store, 'chat-b');
        store.attachments.create(makeAttachment({ id: 'att-a', chatId: chatA.id, sha256: 'sha-1' }));
        store.attachments.create(makeAttachment({ id: 'att-b', chatId: chatB.id, sha256: 'sha-2' }));
        // Same sha256 as att-a, in a different chat -- must not duplicate in the set.
        store.attachments.create(makeAttachment({ id: 'att-c', chatId: chatB.id, sha256: 'sha-1' }));

        expect(store.attachments.referencedShas()).toEqual(new Set(['sha-1', 'sha-2']));

        store.attachments.delete('att-b');
        expect(store.attachments.referencedShas()).toEqual(new Set(['sha-1']));
      });

      it('referencedShas is empty when there are no attachment rows at all', () => {
        expect(store.attachments.referencedShas()).toEqual(new Set());
      });
    });

    it('usage: create/get round-trip', () => {
      const { chat, profileId, connectionId, modelId } = seedChat(store, 'chat-a');
      const message = store.messages.create(makeMessageInput({ id: 'msg-a', chatId: chat.id }));
      store.usage.create(
        makeUsageRecord({
          id: 'usage-a',
          chatId: chat.id,
          messageId: message.id,
          profileId,
          connectionId,
          modelId,
          tokensIn: 42,
        })
      );
      expect(store.usage.get('usage-a')).toMatchObject({ id: 'usage-a', chatId: chat.id, tokensIn: 42 });
    });

    it("usage: a background call's purpose and the cache writes round-trip", () => {
      const { chat, profileId, connectionId, modelId } = seedChat(store, 'chat-a');
      const message = store.messages.create(makeMessageInput({ id: 'msg-a', chatId: chat.id }));
      const base = { chatId: chat.id, messageId: message.id, profileId, connectionId, modelId };
      store.usage.create(makeUsageRecord({ ...base, id: 'usage-memory', purpose: 'memory', tokensCacheWrite: 7 }));
      store.usage.create(makeUsageRecord({ ...base, id: 'usage-own' }));
      expect(store.usage.get('usage-memory')).toMatchObject({ purpose: 'memory', tokensCacheWrite: 7 });
      expect(store.usage.get('usage-own')).not.toHaveProperty('purpose');
    });

    it('mcpServers: create/get round-trip', () => {
      store.mcpServers.create(makeMcpServer({ id: 'mcp-a', name: 'My MCP Server' }));
      expect(store.mcpServers.get('mcp-a')).toMatchObject({ id: 'mcp-a', name: 'My MCP Server' });
    });

    it('mcpServers: the oauth summary round-trips, and an update can clear it', () => {
      const oauth = { clientId: 'client-1', clientSecretRef: 'mcp:mcp-o:oauth:client-secret', account: 'alice@example.com', signedInAt: 1_760_000_000_000 };
      store.mcpServers.create(makeMcpServer({ id: 'mcp-o', transport: 'http', command: null, url: 'https://mcp.example.com/mcp', oauth }));
      expect(store.mcpServers.get('mcp-o')!.oauth).toEqual(oauth);
      store.mcpServers.update('mcp-o', { oauth: null });
      expect(store.mcpServers.get('mcp-o')!.oauth).toBeNull();
    });

    it('audit: create/get round-trip, defaulting createdAt', () => {
      const { chat } = seedChat(store, 'chat-a');
      const message = store.messages.create(makeMessageInput({ id: 'msg-a', chatId: chat.id }));
      const created = store.audit.create(makeAuditInput({ id: 'audit-a', chatId: chat.id, messageId: message.id }));

      expectRecentTimestamp(created.createdAt);
      expect(store.audit.get('audit-a')).toMatchObject({ id: 'audit-a', chatId: chat.id });
    });

    it('audit: records the machine a decision was made on, defaulting to this one', () => {
      const { chat } = seedChat(store, 'chat-a');
      const message = store.messages.create(makeMessageInput({ id: 'msg-a', chatId: chat.id }));
      expect(store.audit.create(makeAuditInput({ id: 'a1', chatId: chat.id, messageId: message.id })).decidedOnNode).toBe(store.nodes.self().id);
      store.audit.create({ ...makeAuditInput({ id: 'a2', chatId: chat.id, messageId: message.id }), decidedOnNode: 'laptop' });
      expect(store.audit.get('a2')!.decidedOnNode).toBe('laptop');
      expect(store.audit.get('a1')!.decidedOnNode).toBe(store.nodes.self().id);
    });

    describe('peers', () => {
      function makePeer(nodeId: string, fingerprint: string) {
        return {
          nodeId,
          name: `Machine ${nodeId}`,
          fingerprint,
          addresses: ['192.168.1.10:4748', 'pc.lan:4748'],
          issuedTokenHash: 'ab'.repeat(32),
          heldTokenRef: `peer-token:${nodeId}`,
          platform: 'win32',
          lastSeenAt: null,
          lastSyncSeq: 0,
          pairedAt: nodeId === 'pc' ? 1 : 2,
        };
      }

      it('create/get round-trip, looked up by node id or fingerprint, listed by pairing time', () => {
        store.peers.create(makePeer('pc', 'f1'.repeat(32)));
        store.peers.create(makePeer('laptop', 'f2'.repeat(32)));
        expect(store.peers.get('pc')).toEqual(makePeer('pc', 'f1'.repeat(32)));
        expect(store.peers.getByFingerprint('f2'.repeat(32))!.nodeId).toBe('laptop');
        expect(store.peers.getByFingerprint('nope')).toBeNull();
        expect(store.peers.get('nope')).toBeNull();
        expect(store.peers.list().map((p) => p.nodeId)).toEqual(['pc', 'laptop']);
      });

      it('refuses a second peer with the same node id or fingerprint', () => {
        store.peers.create(makePeer('pc', 'f1'.repeat(32)));
        expect(() => store.peers.create(makePeer('pc', 'f3'.repeat(32)))).toThrow();
        expect(() => store.peers.create(makePeer('other', 'f1'.repeat(32)))).toThrow();
      });

      it('update persists a patch (addresses as a list), update of an unknown peer throws, delete is idempotent', () => {
        store.peers.create(makePeer('pc', 'f1'.repeat(32)));
        const updated = store.peers.update('pc', { name: 'PC', addresses: ['pc.lan:4748'], lastSeenAt: 5, lastSyncSeq: 42 });
        expect(updated).toMatchObject({ name: 'PC', addresses: ['pc.lan:4748'], lastSeenAt: 5, lastSyncSeq: 42 });
        expect(store.peers.get('pc')).toMatchObject({ name: 'PC', addresses: ['pc.lan:4748'], lastSeenAt: 5, lastSyncSeq: 42 });
        expect(() => store.peers.update('nope', { name: 'x' })).toThrow(Error);
        store.peers.delete('pc');
        expect(store.peers.get('pc')).toBeNull();
        expect(() => store.peers.delete('pc')).not.toThrow();
      });
    });

    describe('messages', () => {
      it('create/get round-trip, defaulting createdAt', () => {
        const { chat } = seedChat(store, 'chat-a');
        const created = store.messages.create(makeMessageInput({ id: 'msg-a', chatId: chat.id }));

        expectRecentTimestamp(created.createdAt);
        expect(store.messages.get('msg-a')).toMatchObject({ id: 'msg-a', chatId: chat.id });
        expect(store.messages.get('does-not-exist')).toBeNull();
      });

      it('engineMeta: absent by default, set by updateEngineMeta, carried by get and pathToRoot', () => {
        const { chat } = seedChat(store, 'chat-a');
        store.messages.create(makeMessageInput({ id: 'u1', chatId: chat.id }));
        store.messages.create(makeMessageInput({ id: 'a1', chatId: chat.id, parentId: 'u1', role: 'assistant' }));
        expect('engineMeta' in store.messages.get('a1')!).toBe(false);
        const meta = { engine: 'claude_code' as const, sessionId: 's1', backend: 'claude', cwd: '/ws' };
        store.messages.updateEngineMeta('a1', meta);
        expect(store.messages.get('a1')!.engineMeta).toEqual(meta);
        expect(store.messages.pathToRoot('a1')[1]!.engineMeta).toEqual(meta);
        expect('engineMeta' in store.messages.pathToRoot('a1')[0]!).toBe(false);
        expect(store.messages.children('u1')[0]!.engineMeta).toEqual(meta);
        expect(() => store.messages.updateEngineMeta('nope', meta)).toThrow();
      });

      it('keptAt: absent by default, set by markKept, carried by get, children and pathToRoot', () => {
        const { chat } = seedChat(store, 'chat-a');
        store.messages.create(makeMessageInput({ id: 'u1', chatId: chat.id }));
        store.messages.create(makeMessageInput({ id: 'a1', chatId: chat.id, parentId: 'u1', role: 'assistant' }));
        expect('keptAt' in store.messages.get('a1')!).toBe(false);
        store.messages.markKept('a1', 1234);
        expect(store.messages.get('a1')!.keptAt).toBe(1234);
        expect(store.messages.children('u1')[0]!.keptAt).toBe(1234);
        expect(store.messages.pathToRoot('a1')[1]!.keptAt).toBe(1234);
        expect('keptAt' in store.messages.pathToRoot('a1')[0]!).toBe(false);
        store.messages.markKept('a1', 5678);
        expect(store.messages.get('a1')!.keptAt).toBe(5678);
        expect(() => store.messages.markKept('nope', 1)).toThrow();
      });

      it('latestBySession returns the newest message carrying that session id in the chat', () => {
        const { chat } = seedChat(store, 'chat-a');
        const meta = (sessionId: string) => ({ engine: 'claude_code' as const, sessionId, backend: 'claude', cwd: '/ws' });
        store.messages.create(makeMessageInput({ id: 'u1', chatId: chat.id, createdAt: 1 }));
        store.messages.create(makeMessageInput({ id: 'a1', chatId: chat.id, parentId: 'u1', role: 'assistant', createdAt: 2 }));
        store.messages.create(makeMessageInput({ id: 'u2', chatId: chat.id, parentId: 'a1', createdAt: 3 }));
        store.messages.create(makeMessageInput({ id: 'a2', chatId: chat.id, parentId: 'u2', role: 'assistant', createdAt: 4 }));
        store.messages.updateEngineMeta('a1', meta('s1'));
        expect(store.messages.latestBySession(chat.id, 's1')!.id).toBe('a1');
        store.messages.updateEngineMeta('a2', meta('s1'));
        expect(store.messages.latestBySession(chat.id, 's1')!.id).toBe('a2');
        expect(store.messages.latestBySession(chat.id, 'other')).toBeNull();
      });

      it('children returns child messages ordered by creation time, not insertion order', () => {
        const { chat } = seedChat(store, 'chat-a');
        store.messages.create(makeMessageInput({ id: 'parent', chatId: chat.id, createdAt: 1 }));
        // deliberately inserted out of chronological order
        store.messages.create(makeMessageInput({ id: 'child-2', chatId: chat.id, parentId: 'parent', createdAt: 30 }));
        store.messages.create(makeMessageInput({ id: 'child-1', chatId: chat.id, parentId: 'parent', createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'child-3', chatId: chat.id, parentId: 'parent', createdAt: 20 }));

        expect(store.messages.children('parent').map((m) => m.id)).toEqual(['child-1', 'child-3', 'child-2']);
      });

      // A compare turn queries several models for the same user turn at
      // once, so their replies routinely land in the same millisecond --
      // `createdAt` alone cannot order them, and an implementation that only
      // sorts by `createdAt` would return them in whatever order they
      // happen to be stored, not a deterministic one. Ids are deliberately
      // created out of alphabetical order here so a correct id tie-break is
      // the only way to pass.
      it('children breaks a created_at tie by id (the compare-turn case: several replies in the same millisecond)', () => {
        const { chat } = seedChat(store, 'chat-a');
        store.messages.create(makeMessageInput({ id: 'parent', chatId: chat.id, createdAt: 1 }));
        store.messages.create(makeMessageInput({ id: 'reply-c', chatId: chat.id, parentId: 'parent', createdAt: 5 }));
        store.messages.create(makeMessageInput({ id: 'reply-a', chatId: chat.id, parentId: 'parent', createdAt: 5 }));
        store.messages.create(makeMessageInput({ id: 'reply-b', chatId: chat.id, parentId: 'parent', createdAt: 5 }));

        expect(store.messages.children('parent').map((m) => m.id)).toEqual(['reply-a', 'reply-b', 'reply-c']);
      });

      it('roots returns only the given chat\'s root messages', () => {
        const { chat: chatA } = seedChat(store, 'chat-a');
        const { chat: chatB } = seedChat(store, 'chat-b');
        store.messages.create(makeMessageInput({ id: 'root-a1', chatId: chatA.id, createdAt: 1 }));
        store.messages.create(makeMessageInput({ id: 'root-a2', chatId: chatA.id, createdAt: 2 }));
        store.messages.create(makeMessageInput({ id: 'child-a1', chatId: chatA.id, parentId: 'root-a1', createdAt: 3 }));
        store.messages.create(makeMessageInput({ id: 'root-b1', chatId: chatB.id, createdAt: 1 }));

        expect(store.messages.roots(chatA.id).map((m) => m.id).sort()).toEqual(['root-a1', 'root-a2']);
      });

      it('pathToRoot returns messages in root -> leaf order', () => {
        const { chat } = seedChat(store, 'chat-a');
        store.messages.create(makeMessageInput({ id: 'root', chatId: chat.id, createdAt: 1 }));
        store.messages.create(makeMessageInput({ id: 'mid', chatId: chat.id, parentId: 'root', createdAt: 2 }));
        store.messages.create(makeMessageInput({ id: 'leaf', chatId: chat.id, parentId: 'mid', createdAt: 3 }));

        expect(store.messages.pathToRoot('leaf').map((m) => m.id)).toEqual(['root', 'mid', 'leaf']);
      });

      it('updateParts persists the new parts', () => {
        const { chat } = seedChat(store, 'chat-a');
        store.messages.create(makeMessageInput({ id: 'msg-a', chatId: chat.id }));
        const newParts: Part[] = [{ type: 'text', text: 'updated content' }];

        store.messages.updateParts('msg-a', newParts);

        expect(store.messages.get('msg-a')?.parts).toEqual(newParts);
      });

      it("reviseParts persists a finished message's new parts, leaving its status alone", () => {
        const { chat } = seedChat(store, 'chat-a');
        store.messages.create(makeMessageInput({ id: 'msg-a', chatId: chat.id, status: 'complete' }));
        const newParts: Part[] = [{ type: 'text', text: 'revised content' }];

        store.messages.reviseParts('msg-a', newParts);

        expect(store.messages.get('msg-a')).toMatchObject({ parts: newParts, status: 'complete' });
      });

      it('updateStatus persists the status and error', () => {
        const { chat } = seedChat(store, 'chat-a');
        store.messages.create(makeMessageInput({ id: 'msg-a', chatId: chat.id, status: 'streaming' }));

        store.messages.updateStatus('msg-a', 'error', { kind: 'transient', message: 'boom', retryable: true });

        const after = store.messages.get('msg-a');
        expect(after?.status).toBe('error');
        expect(after?.error).toEqual({ kind: 'transient', message: 'boom', retryable: true });
      });

      it('searchText finds a message by a word appearing in one of its text parts', () => {
        const { chat } = seedChat(store, 'chat-a');
        store.messages.create(
          makeMessageInput({
            id: 'msg-findable',
            chatId: chat.id,
            parts: [{ type: 'text', text: 'The quick brown fox jumps' }],
          })
        );

        const results = store.messages.searchText('brown', 10);

        expect(results.some((r) => r.messageId === 'msg-findable')).toBe(true);
      });

      it('searchText does not match a message whose only text lives in a different chat\'s message', () => {
        const { chat: chatA } = seedChat(store, 'chat-a');
        const { chat: chatB } = seedChat(store, 'chat-b');
        store.messages.create(
          makeMessageInput({
            id: 'msg-chat-a',
            chatId: chatA.id,
            parts: [{ type: 'text', text: 'zephyrwombat unique token' }],
          })
        );
        store.messages.create(
          makeMessageInput({
            id: 'msg-chat-b',
            chatId: chatB.id,
            parts: [{ type: 'text', text: 'a totally unrelated message' }],
          })
        );

        const results = store.messages.searchText('zephyrwombat', 10);

        expect(results.map((r) => r.messageId)).toEqual(['msg-chat-a']);
        expect(results.every((r) => r.chatId === chatA.id)).toBe(true);
      });

      // Every one of these is an ordinary thing a person might type into a
      // search box, not an adversarial payload -- a lone quote, a trailing
      // boolean operator, an unclosed paren, a leading dash, and a
      // `col:value` form. Against a raw FTS5 MATCH these throw a syntax
      // error; the fix must escape/tolerate them instead of crashing the
      // search. Kept permissive on purpose (no snippet/ranking assertions)
      // per the brief -- the point is "doesn't throw", not "matches exactly
      // this way".
      it.each([
        ['a lone double quote', '"'],
        ['a dangling boolean operator', 'banana AND'],
        ['an unclosed parenthesis', '(unclosed'],
        ['a leading dash (NOT-prefix syntax)', '-banana'],
        ['column-filter syntax', 'col:banana'],
      ])('searchText does not throw for %s (%j)', (_label, query) => {
        const { chat } = seedChat(store, 'chat-a');
        store.messages.create(
          makeMessageInput({
            id: 'msg-a',
            chatId: chat.id,
            parts: [{ type: 'text', text: 'ordinary message content' }],
          })
        );

        expect(() => store.messages.searchText(query, 10)).not.toThrow();
      });

      it('searchText still finds a message by an ordinary word after tricky queries have run', () => {
        const { chat } = seedChat(store, 'chat-a');
        store.messages.create(
          makeMessageInput({
            id: 'msg-mango',
            chatId: chat.id,
            parts: [{ type: 'text', text: 'The mango recipe needs banana and honey' }],
          })
        );

        // Run the same tricky queries as above first, to prove they leave
        // ordinary search working rather than merely not crashing in isolation.
        for (const query of ['"', 'banana AND', '(unclosed', '-banana', 'col:banana']) {
          store.messages.searchText(query, 10);
        }

        const results = store.messages.searchText('mango', 10);
        expect(results.some((r) => r.messageId === 'msg-mango')).toBe(true);
      });

      it('searchText treats a dangling "AND" as a literal word, finding a message containing both words', () => {
        const { chat } = seedChat(store, 'chat-a');
        store.messages.create(
          makeMessageInput({
            id: 'msg-both-words',
            chatId: chat.id,
            parts: [{ type: 'text', text: 'banana and honey on toast' }],
          })
        );

        const results = store.messages.searchText('banana AND', 10);

        expect(results.some((r) => r.messageId === 'msg-both-words')).toBe(true);
      });

      it('searchText needs every word in one message, in any order, and pages with an offset', () => {
        const { chat } = seedChat(store, 'chat-a');
        for (let i = 0; i < 5; i++) {
          store.messages.create(makeMessageInput({ id: `msg-page-${i}`, chatId: chat.id, parts: [{ type: 'text', text: `staging box quince ${i}` }] }));
        }
        store.messages.create(makeMessageInput({ id: 'msg-half', chatId: chat.id, parts: [{ type: 'text', text: 'only quince here' }] }));

        expect(store.messages.searchText('box staging', 10).map((r) => r.messageId).sort()).toEqual(['msg-page-0', 'msg-page-1', 'msg-page-2', 'msg-page-3', 'msg-page-4']);
        const first = store.messages.searchText('quince staging', 2).map((r) => r.messageId);
        const rest = store.messages.searchText('quince staging', 10, 2).map((r) => r.messageId);
        expect(first).toHaveLength(2);
        expect(rest).toHaveLength(3);
        expect([...first, ...rest].sort()).toEqual(['msg-page-0', 'msg-page-1', 'msg-page-2', 'msg-page-3', 'msg-page-4']);
      });

      it('searchChats lists each matching chat once, however many of its messages match', () => {
        const { chat: busy } = seedChat(store, 'chat-busy');
        const { chat: quiet } = seedChat(store, 'chat-quiet');
        seedChat(store, 'chat-none');
        for (let i = 0; i < 5; i++) {
          store.messages.create(makeMessageInput({ id: `msg-busy-${i}`, chatId: busy.id, parts: [{ type: 'text', text: `kumquat ledger ${i}` }] }));
        }
        store.messages.create(makeMessageInput({ id: 'msg-quiet', chatId: quiet.id, parts: [{ type: 'text', text: 'one kumquat' }] }));
        store.messages.create(makeMessageInput({ id: 'msg-none', chatId: 'chat-none', parts: [{ type: 'text', text: 'nothing here' }] }));

        expect(store.messages.searchChats('kumquat', 10).sort()).toEqual([busy.id, quiet.id]);
        // A limit of 2 still reaches the second chat: the busy chat's five hits count once.
        expect(store.messages.searchChats('kumquat', 2)).toHaveLength(2);
        expect(store.messages.searchChats('kumquat', 1)).toHaveLength(1);
        expect(store.messages.searchChats('   ', 10)).toEqual([]);
        expect(() => store.messages.searchChats('"', 10)).not.toThrow();
      });

      it('create throws on a duplicate id', () => {
        const { chat } = seedChat(store, 'chat-a');
        store.messages.create(makeMessageInput({ id: 'msg-a', chatId: chat.id }));

        expect(() => store.messages.create(makeMessageInput({ id: 'msg-a', chatId: chat.id }))).toThrow(Error);
      });

      it('create throws on a self-referencing parentId', () => {
        const { chat } = seedChat(store, 'chat-a');

        expect(() =>
          store.messages.create(makeMessageInput({ id: 'msg-self', chatId: chat.id, parentId: 'msg-self' }))
        ).toThrow(Error);
      });

      it('pathToRoot returns [] for an unknown id', () => {
        expect(store.messages.pathToRoot('does-not-exist')).toEqual([]);
      });

      it('updateParts throws when the id does not exist', () => {
        expect(() => store.messages.updateParts('does-not-exist', [{ type: 'text', text: 'x' }])).toThrow(Error);
      });

      it('reviseParts throws when the id does not exist', () => {
        expect(() => store.messages.reviseParts('does-not-exist', [{ type: 'text', text: 'x' }])).toThrow(Error);
      });

      it('updateStatus throws when the id does not exist', () => {
        expect(() => store.messages.updateStatus('does-not-exist', 'complete')).toThrow(Error);
      });

      it('listByStatus returns every message at that status across every chat, and none at another status', () => {
        const { chat: chatA } = seedChat(store, 'chat-a');
        const { chat: chatB } = seedChat(store, 'chat-b');
        store.messages.create(makeMessageInput({ id: 'streaming-a', chatId: chatA.id, status: 'streaming' }));
        store.messages.create(makeMessageInput({ id: 'streaming-b', chatId: chatB.id, status: 'streaming' }));
        store.messages.create(makeMessageInput({ id: 'complete-a', chatId: chatA.id, status: 'complete' }));

        expect(store.messages.listByStatus('streaming').map((m) => m.id).sort()).toEqual(['streaming-a', 'streaming-b']);
        expect(store.messages.listByStatus('complete').map((m) => m.id)).toEqual(['complete-a']);
      });

      it('listByStatus returns [] when nothing is at that status', () => {
        expect(store.messages.listByStatus('streaming')).toEqual([]);
      });

      it('listStreaming returns the replies still streaming in that chat only, oldest first, and follows their status', () => {
        const { chat: chatA } = seedChat(store, 'chat-a');
        const { chat: chatB } = seedChat(store, 'chat-b');
        store.messages.create(makeMessageInput({ id: 'second-a', chatId: chatA.id, status: 'streaming', createdAt: 20 }));
        store.messages.create(makeMessageInput({ id: 'first-a', chatId: chatA.id, status: 'streaming', createdAt: 10 }));
        store.messages.create(makeMessageInput({ id: 'streaming-b', chatId: chatB.id, status: 'streaming', createdAt: 5 }));
        store.messages.create(makeMessageInput({ id: 'complete-a', chatId: chatA.id, status: 'complete', createdAt: 1 }));

        expect(store.messages.listStreaming(chatA.id).map((m) => m.id)).toEqual(['first-a', 'second-a']);
        expect(store.messages.listStreaming(chatA.id)[0]).toEqual(store.messages.get('first-a'));
        expect(store.messages.listStreaming(chatB.id).map((m) => m.id)).toEqual(['streaming-b']);
        expect(store.messages.listStreaming('no-such-chat')).toEqual([]);

        store.messages.updateStatus('first-a', 'complete');
        store.messages.updateStatus('complete-a', 'streaming');
        expect(store.messages.listStreaming(chatA.id).map((m) => m.id)).toEqual(['complete-a', 'second-a']);
      });

      it('listWithSubagentStatus returns every message, in any chat and at any status, with a sub-agent card at that status', () => {
        const { chat: chatA } = seedChat(store, 'chat-a');
        const { chat: chatB } = seedChat(store, 'chat-b');
        const card = (callId: string, status: 'background' | 'running' | 'complete'): Part => ({
          type: 'subagent', callId, label: callId, prompt: 'p', profileId: 'p', profileName: 'P', modelId: 'm', status, parts: [{ type: 'text', text: 'background' }],
        });
        store.messages.create(makeMessageInput({ id: 'done-a', chatId: chatA.id, role: 'assistant', status: 'complete', parts: [{ type: 'text', text: 'hi' }, card('t1', 'complete'), card('t2', 'background')] }));
        store.messages.create(makeMessageInput({ id: 'failed-b', chatId: chatB.id, role: 'assistant', status: 'error', parts: [card('t3', 'background')] }));
        store.messages.create(makeMessageInput({ id: 'running-a', chatId: chatA.id, role: 'assistant', status: 'complete', parts: [card('t4', 'running')] }));
        store.messages.create(makeMessageInput({ id: 'text-a', chatId: chatA.id, status: 'complete', parts: [{ type: 'text', text: '"status":"background"' }] }));

        expect(store.messages.listWithSubagentStatus('background').map((m) => m.id).sort()).toEqual(['done-a', 'failed-b']);
        expect(store.messages.listWithSubagentStatus('running').map((m) => m.id)).toEqual(['running-a']);
        expect(store.messages.listWithSubagentStatus('queued')).toEqual([]);
      });
    });

    describe('grants', () => {
      it('create/get round-trip', () => {
        const { chat } = seedChat(store, 'chat-a');
        store.grants.create(makeGrant({ id: 'grant-a', chatId: chat.id }));
        expect(store.grants.get('grant-a')).toMatchObject({ id: 'grant-a', chatId: chat.id });
      });

      it('list filters grants by chat', () => {
        const { chat: chatA } = seedChat(store, 'chat-a');
        const { chat: chatB } = seedChat(store, 'chat-b');
        store.grants.create(makeGrant({ id: 'grant-a', chatId: chatA.id }));
        store.grants.create(makeGrant({ id: 'grant-b', chatId: chatB.id }));

        expect(store.grants.list(chatA.id).map((g) => g.id)).toEqual(['grant-a']);
      });
    });

    describe('schedules', () => {
      const rule = { cadence: 'daily' as const, time: '09:00' };

      function seedTargets(): { chatId: string; profileId: string } {
        const { chat, profileId } = seedChat(store, 'chat-a');
        store.projects.create({ id: 'proj-a', name: 'Alpha', workspace: null, defaultProfileId: null });
        return { chatId: chat.id, profileId };
      }

      function schedule(over: { id: string } & Partial<Schedule>, ids: { chatId: string; profileId: string }): NewSchedule {
        return {
          name: 'Weekly report',
          prompt: 'hello',
          profileId: ids.profileId,
          target: { kind: 'chat', chatId: ids.chatId },
          rule,
          timezone: 'Europe/London',
          enabled: true,
          nextRunAt: 1000,
          ...over,
        };
      }

      const SHA_A = 'a'.repeat(64);
      const SHA_B = 'b'.repeat(64);

      function scheduleAttachment(over: { id: string; scheduleId: string } & Partial<ScheduleAttachment>): ScheduleAttachment {
        return { filename: 'notes.txt', mime: 'text/plain', size: 5, sha256: SHA_A, storagePath: `/blobs/aa/${SHA_A}`, extractedText: 'hello', createdAt: 1, ...over };
      }

      function run(over: { id: string; scheduleId: string } & Partial<ScheduleRun>): NewScheduleRun {
        return { trigger: 'scheduled', dueAt: 1000, startedAt: 1000, status: 'running', ...over };
      }

      it('create/get/list/update/delete round-trip, defaulting the timestamps to now', () => {
        const ids = seedTargets();
        const created = store.schedules.create(schedule({ id: 's1' }, ids));
        expectRecentTimestamp(created.createdAt);
        expectRecentTimestamp(created.updatedAt);
        expect(store.schedules.get('s1')).toEqual(created);
        expect(created).not.toHaveProperty('invalid');
        store.schedules.create(schedule({ id: 's2', target: { kind: 'project', projectId: 'proj-a' }, createdAt: 5, updatedAt: 5 }, ids));
        expect(store.schedules.list().map((s) => s.id)).toEqual(['s2', 's1']);
        expect(store.schedules.get('s2')!.target).toEqual({ kind: 'project', projectId: 'proj-a' });

        const weekly = { cadence: 'weekly' as const, time: '07:30', weekdays: [1, 3] };
        const updated = store.schedules.update('s1', { name: 'Daily', rule: weekly, enabled: false, nextRunAt: null, updatedAt: 9 });
        expect(updated).toMatchObject({ name: 'Daily', rule: weekly, enabled: false, nextRunAt: null, updatedAt: 9, prompt: 'hello' });
        expect(store.schedules.get('s1')).toEqual(updated);
        expect(() => store.schedules.update('nope', { name: 'x' })).toThrow(Error);
        expect(() => store.schedules.create(schedule({ id: 's1' }, ids))).toThrow(Error);

        store.schedules.addRun(run({ id: 'r1', scheduleId: 's1' }));
        store.schedules.delete('s1');
        expect(store.schedules.get('s1')).toBeNull();
        expect(store.schedules.runs('s1')).toEqual([]);
        expect(() => store.schedules.delete('s1')).not.toThrow();
      });

      it('autoMode defaults to false and round-trips through create and update', () => {
        const ids = seedTargets();
        expect(store.schedules.create(schedule({ id: 's1' }, ids)).autoMode).toBe(false);
        expect(store.schedules.create(schedule({ id: 's2', autoMode: true }, ids)).autoMode).toBe(true);
        expect(store.schedules.update('s1', { autoMode: true }).autoMode).toBe(true);
        expect(store.schedules.get('s1')!.autoMode).toBe(true);
        expect(store.schedules.update('s2', { name: 'Renamed' }).autoMode).toBe(true);
        expect(store.schedules.update('s2', { autoMode: false }).autoMode).toBe(false);
        expect(store.schedules.list().map((s) => s.autoMode)).toEqual([true, false]);
      });

      it('timezone changes through update and is kept by other edits', () => {
        const ids = seedTargets();
        store.schedules.create(schedule({ id: 's1', timezone: 'Europe/London' }, ids));
        expect(store.schedules.update('s1', { timezone: 'Asia/Tokyo', nextRunAt: 5 })).toMatchObject({ timezone: 'Asia/Tokyo', nextRunAt: 5 });
        expect(store.schedules.update('s1', { name: 'Renamed' }).timezone).toBe('Asia/Tokyo');
        expect(store.schedules.get('s1')!.timezone).toBe('Asia/Tokyo');
      });

      it('timeLimitMinutes defaults to 30, keeps null for no limit, and round-trips through create and update', () => {
        const ids = seedTargets();
        expect(store.schedules.create(schedule({ id: 's1' }, ids)).timeLimitMinutes).toBe(30);
        expect(store.schedules.create(schedule({ id: 's2', timeLimitMinutes: null }, ids)).timeLimitMinutes).toBeNull();
        expect(store.schedules.create(schedule({ id: 's3', timeLimitMinutes: 240 }, ids)).timeLimitMinutes).toBe(240);
        expect(store.schedules.update('s1', { timeLimitMinutes: null }).timeLimitMinutes).toBeNull();
        expect(store.schedules.get('s1')!.timeLimitMinutes).toBeNull();
        expect(store.schedules.update('s2', { name: 'Renamed' }).timeLimitMinutes).toBeNull();
        expect(store.schedules.update('s2', { timeLimitMinutes: 10 }).timeLimitMinutes).toBe(10);
        expect(store.schedules.update('s3', { enabled: false }).timeLimitMinutes).toBe(240);
        expect(store.schedules.list().map((s) => s.timeLimitMinutes)).toEqual([null, 10, 240]);
      });

      it('due lists enabled schedules whose time has come, oldest due first', () => {
        const ids = seedTargets();
        store.schedules.create(schedule({ id: 'late', nextRunAt: 500 }, ids));
        store.schedules.create(schedule({ id: 'now', nextRunAt: 1000 }, ids));
        store.schedules.create(schedule({ id: 'later', nextRunAt: 2000 }, ids));
        store.schedules.create(schedule({ id: 'paused', enabled: false, nextRunAt: null }, ids));
        store.schedules.create(schedule({ id: 'off', enabled: false, nextRunAt: 100 }, ids));
        expect(store.schedules.due(1000).map((s) => s.id)).toEqual(['late', 'now']);
        expect(store.schedules.due(499)).toEqual([]);
      });

      it(`keeps the newest ${SCHEDULE_RUNS_KEPT} runs per schedule, newest first`, () => {
        const ids = seedTargets();
        store.schedules.create(schedule({ id: 's1' }, ids));
        store.schedules.create(schedule({ id: 's2' }, ids));
        for (let i = 0; i <= SCHEDULE_RUNS_KEPT; i++) store.schedules.addRun(run({ id: `r${i}`, scheduleId: 's1', startedAt: i, status: 'complete' }));
        store.schedules.addRun(run({ id: 'other', scheduleId: 's2' }));
        const runs = store.schedules.runs('s1');
        expect(runs).toHaveLength(SCHEDULE_RUNS_KEPT);
        expect(runs[0]!.id).toBe(`r${SCHEDULE_RUNS_KEPT}`);
        expect(runs.some((r) => r.id === 'r0')).toBe(false);
        expect(store.schedules.runs('s2').map((r) => r.id)).toEqual(['other']);
        expect(() => store.schedules.addRun(run({ id: 'orphan', scheduleId: 'nope' }))).toThrow(Error);
      });

      it('addRun fills the defaults; updateRun merges a patch and returns null for a run that is gone', () => {
        const ids = seedTargets();
        store.schedules.create(schedule({ id: 's1' }, ids));
        expect(store.schedules.addRun(run({ id: 'r1', scheduleId: 's1' }))).toEqual({
          id: 'r1', scheduleId: 's1', trigger: 'scheduled', dueAt: 1000, startedAt: 1000, finishedAt: null, status: 'running',
          detail: null, chatId: null, createdChat: false, userMessageId: null, messageId: null, refusedCalls: 0,
        });
        const updated = store.schedules.updateRun('r1', { status: 'complete', finishedAt: 2000, chatId: ids.chatId, refusedCalls: 2 });
        expect(updated).toMatchObject({ status: 'complete', finishedAt: 2000, chatId: ids.chatId, refusedCalls: 2, trigger: 'scheduled' });
        expect(store.schedules.runs('s1')[0]).toEqual(updated);
        expect(store.schedules.updateRun('missing', { status: 'error' })).toBeNull();
      });

      it("keeps a schedule's attachments oldest first; they go with the schedule, its chat included", () => {
        const ids = seedTargets();
        store.schedules.create(schedule({ id: 's1', target: { kind: 'project', projectId: 'proj-a' } }, ids));
        store.schedules.create(schedule({ id: 's2' }, ids));
        const a1 = store.schedules.addAttachment(scheduleAttachment({ id: 'a1', scheduleId: 's1', createdAt: 2 }));
        store.schedules.addAttachment(scheduleAttachment({ id: 'a2', scheduleId: 's1', sha256: SHA_B, filename: 'photo.png', mime: 'image/png', extractedText: null, createdAt: 1 }));
        store.schedules.addAttachment(scheduleAttachment({ id: 'b1', scheduleId: 's2' }));
        expect(a1).toEqual(scheduleAttachment({ id: 'a1', scheduleId: 's1', createdAt: 2 }));
        expect(store.schedules.getAttachment('a1')).toEqual(a1);
        expect(store.schedules.getAttachment('nope')).toBeNull();
        expect(store.schedules.attachments('s1').map((a) => a.id)).toEqual(['a2', 'a1']);
        expect(store.schedules.attachments('nope')).toEqual([]);
        expect(() => store.schedules.addAttachment(scheduleAttachment({ id: 'a3', scheduleId: 'nope' }))).toThrow(Error);
        expect(() => store.schedules.addAttachment(scheduleAttachment({ id: 'a1', scheduleId: 's2' }))).toThrow(Error);

        store.schedules.deleteAttachment('a2');
        store.schedules.deleteAttachment('nope');
        expect(store.schedules.attachments('s1').map((a) => a.id)).toEqual(['a1']);
        store.schedules.delete('s1');
        expect(store.schedules.getAttachment('a1')).toBeNull();
        expect(store.schedules.attachments('s1')).toEqual([]);
        // s2 targets the chat: deleting the chat deletes it, and its attachments with it.
        store.chats.delete(ids.chatId);
        expect(store.schedules.getAttachment('b1')).toBeNull();
      });

      it("counts a schedule's attachment as referencing its blob, so blob GC keeps it until the schedule goes", () => {
        const ids = seedTargets();
        store.schedules.create(schedule({ id: 's1', target: { kind: 'project', projectId: 'proj-a' } }, ids));
        expect(store.attachments.isReferenced(SHA_A)).toBe(false);
        store.schedules.addAttachment(scheduleAttachment({ id: 'a1', scheduleId: 's1' }));
        expect(store.attachments.isReferenced(SHA_A)).toBe(true);
        expect(store.attachments.referencedShas()).toEqual(new Set([SHA_A]));
        store.schedules.delete('s1');
        expect(store.attachments.isReferenced(SHA_A)).toBe(false);
        expect(store.attachments.referencedShas()).toEqual(new Set());
      });

      it('lastRun, lastCompleted and runningRuns', () => {
        const ids = seedTargets();
        store.schedules.create(schedule({ id: 's1' }, ids));
        expect(store.schedules.lastRun('s1')).toBeNull();
        expect(store.schedules.lastCompleted('s1')).toBeNull();
        store.schedules.addRun(run({ id: 'r1', scheduleId: 's1', startedAt: 1, status: 'complete' }));
        store.schedules.addRun(run({ id: 'r2', scheduleId: 's1', startedAt: 2, status: 'error' }));
        store.schedules.addRun(run({ id: 'r3', scheduleId: 's1', startedAt: 3, status: 'running' }));
        expect(store.schedules.lastRun('s1')!.id).toBe('r3');
        expect(store.schedules.lastCompleted('s1')!.id).toBe('r1');
        expect(store.schedules.runningRuns().map((r) => r.id)).toEqual(['r3']);
      });

      it("deleting the target chat, the project or the profile deletes the schedule; deleting a run's chat keeps the run without it", () => {
        const ids = seedTargets();
        const { profileId: otherProfile } = seedProfile(store, 'sched-profile');
        const { chat: runChat } = seedChat(store, 'chat-b');
        store.schedules.create(schedule({ id: 'on-chat' }, ids));
        store.schedules.create(schedule({ id: 'on-project', target: { kind: 'project', projectId: 'proj-a' } }, ids));
        store.schedules.create(schedule({ id: 'on-profile', profileId: otherProfile }, ids));
        store.schedules.addRun(run({ id: 'made', scheduleId: 'on-project', chatId: runChat.id, createdChat: true }));

        store.chats.delete(runChat.id);
        expect(store.schedules.runs('on-project')[0]).toMatchObject({ id: 'made', chatId: null });

        store.profiles.delete(otherProfile);
        expect(store.schedules.get('on-profile')).toBeNull();
        store.projects.delete('proj-a');
        expect(store.schedules.get('on-project')).toBeNull();
        store.chats.delete(ids.chatId);
        expect(store.schedules.get('on-chat')).toBeNull();
      });

      it('madeChat is true only for a chat a run created', () => {
        const ids = seedTargets();
        const { chat: made } = seedChat(store, 'chat-made');
        store.schedules.create(schedule({ id: 's1', target: { kind: 'project', projectId: 'proj-a' } }, ids));
        store.schedules.addRun(run({ id: 'r1', scheduleId: 's1', chatId: made.id, createdChat: true }));
        store.schedules.addRun(run({ id: 'r2', scheduleId: 's1', chatId: ids.chatId, createdChat: false }));
        expect(store.schedules.madeChat(made.id)).toBe(true);
        expect(store.schedules.madeChat(ids.chatId)).toBe(false);
        expect(store.schedules.madeChat('nope')).toBe(false);
      });

      it("records a paired machine's changes newest first and keeps them after the schedule is deleted", () => {
        const ids = seedTargets();
        const t = Date.now() - 1_000;
        store.schedules.create(schedule({ id: 's1' }, ids));
        const made = store.schedules.recordPeerChange({ id: 'c1', scheduleId: 's1', scheduleName: 'Weekly report', action: 'created', fromNode: 'node-laptop', runId: null, at: t });
        expect(made).toEqual({ id: 'c1', scheduleId: 's1', scheduleName: 'Weekly report', action: 'created', fromNode: 'node-laptop', runId: null, at: t });
        store.schedules.recordPeerChange({ id: 'c2', scheduleId: 's1', scheduleName: 'Weekly report', action: 'ran', fromNode: 'node-laptop', runId: 'r1', at: t + 20 });
        store.schedules.recordPeerChange({ id: 'c3', scheduleId: 'other', scheduleName: 'Other', action: 'paused', fromNode: 'node-phone', runId: null, at: t + 15 });
        expectRecentTimestamp(store.schedules.recordPeerChange({ id: 'c4', scheduleId: 's1', scheduleName: 'Weekly report', action: 'deleted', fromNode: 'node-laptop', runId: null }).at);
        store.schedules.delete('s1');
        expect(store.schedules.peerChanges('s1').map((c) => [c.id, c.action, c.runId])).toEqual([
          ['c4', 'deleted', null],
          ['c2', 'ran', 'r1'],
          ['c1', 'created', null],
        ]);
        expect(store.schedules.peerChanges().map((c) => c.id)).toEqual(['c4', 'c2', 'c3', 'c1']);
        expect(store.schedules.peerChanges('nope')).toEqual([]);
      });

      it('never drops a create or an edit to make room: a flood of pauses, resumes and Run nows trims only those, per schedule, keeping the newest of each', () => {
        const t = Date.now() - 100_000;
        const change = (id: string, scheduleId: string, action: SchedulePeerChange['action'], at: number): void => {
          store.schedules.recordPeerChange({ id, scheduleId, scheduleName: 'Report', action, fromNode: 'node-laptop', runId: null, at });
        };
        change('made', 's1', 'created', t);
        change('edit', 's1', 'edited', t + 1);
        change('other-pause', 's2', 'paused', t + 2);
        change('first-run', 's1', 'ran', t + 3);
        const flood = SCHEDULE_PEER_ROUTINE_KEPT * 5;
        for (let i = 0; i < flood; i++) change(`flip-${i}`, 's1', i % 2 === 0 ? 'paused' : 'resumed', t + 10 + i);
        const s1 = store.schedules.peerChanges('s1');
        // The create and the edit are still there; so is the only Run now, older than every pause.
        expect(s1.filter((c) => !c.id.startsWith('flip-')).map((c) => c.id)).toEqual(['first-run', 'edit', 'made']);
        expect(s1.filter((c) => c.id.startsWith('flip-'))).toHaveLength(SCHEDULE_PEER_ROUTINE_KEPT);
        expect(s1[0]!.id).toBe(`flip-${flood - 1}`);
        // Another schedule's routine change isn't touched by this one's flood.
        expect(store.schedules.peerChanges('s2').map((c) => c.id)).toEqual(['other-pause']);
      });

      it('drops a change only once it is older than the days kept, whatever it was', () => {
        const day = 86_400_000;
        const now = Date.now();
        store.schedules.recordPeerChange({ id: 'old-edit', scheduleId: 's1', scheduleName: 'Report', action: 'edited', fromNode: 'node-laptop', runId: null, at: now - (SCHEDULE_PEER_CHANGE_DAYS_KEPT + 1) * day });
        store.schedules.recordPeerChange({ id: 'recent-edit', scheduleId: 's1', scheduleName: 'Report', action: 'edited', fromNode: 'node-laptop', runId: null, at: now - (SCHEDULE_PEER_CHANGE_DAYS_KEPT - 1) * day });
        store.schedules.recordPeerChange({ id: 'now', scheduleId: 's2', scheduleName: 'Other', action: 'paused', fromNode: 'node-laptop', runId: null, at: now });
        expect(store.schedules.peerChanges().map((c) => c.id)).toEqual(['now', 'recent-edit']);
      });
    });

    describe('artifacts', () => {
      const artifact = (over: Partial<Artifact> & { id: string; chatId: string }): Artifact => ({ slug: over.id, kind: 'markdown', language: null, createdAt: 1000, ...over });
      const version = (over: Partial<NewArtifactVersion> & { id: string; artifactId: string }): NewArtifactVersion => ({
        title: 'Notes', content: `content of ${over.id}`, madeBy: 'model', messageId: null, parentVersionId: null, createdAt: 2000, ...over,
      });

      it('create/get round-trip; an unknown id or slug is null', () => {
        seedChat(store, 'chat-a');
        const created = store.artifacts.create(artifact({ id: 'art-1', chatId: 'chat-a', slug: 'plan', kind: 'code', language: 'ts' }));
        expect(created).toEqual({ id: 'art-1', chatId: 'chat-a', slug: 'plan', kind: 'code', language: 'ts', createdAt: 1000 });
        expect(store.artifacts.get('art-1')).toEqual(created);
        expect(store.artifacts.bySlug('chat-a', 'plan')).toEqual(created);
        expect(store.artifacts.get('nope')).toBeNull();
        expect(store.artifacts.bySlug('chat-a', 'nope')).toBeNull();
        expect(store.artifacts.bySlug('nope', 'plan')).toBeNull();
      });

      it('create throws on a duplicate id, and for a chat that does not exist', () => {
        seedChat(store, 'chat-a');
        store.artifacts.create(artifact({ id: 'art-1', chatId: 'chat-a' }));
        expect(() => store.artifacts.create(artifact({ id: 'art-1', chatId: 'chat-a', slug: 'other' }))).toThrow(Error);
        expect(() => store.artifacts.create(artifact({ id: 'art-2', chatId: 'no-such-chat' }))).toThrow(Error);
        expect(store.artifacts.get('art-2')).toBeNull();
      });

      it('a slug belongs to its chat: the same one in two chats names two artifacts', () => {
        seedChat(store, 'chat-a');
        seedChat(store, 'chat-b');
        store.artifacts.create(artifact({ id: 'art-a', chatId: 'chat-a', slug: 'plan' }));
        store.artifacts.create(artifact({ id: 'art-b', chatId: 'chat-b', slug: 'plan' }));
        expect(store.artifacts.bySlug('chat-a', 'plan')!.id).toBe('art-a');
        expect(store.artifacts.bySlug('chat-b', 'plan')!.id).toBe('art-b');
      });

      it("listByChat is the chat's own, oldest first, ties by id; [] for a chat with none", () => {
        seedChat(store, 'chat-a');
        seedChat(store, 'chat-b');
        store.artifacts.create(artifact({ id: 'art-late', chatId: 'chat-a', createdAt: 3000 }));
        store.artifacts.create(artifact({ id: 'art-tie-b', chatId: 'chat-a', createdAt: 2000 }));
        store.artifacts.create(artifact({ id: 'art-tie-a', chatId: 'chat-a', createdAt: 2000 }));
        store.artifacts.create(artifact({ id: 'art-early', chatId: 'chat-a', createdAt: 1000 }));
        store.artifacts.create(artifact({ id: 'art-other', chatId: 'chat-b', createdAt: 500 }));
        expect(store.artifacts.listByChat('chat-a').map((a) => a.id)).toEqual(['art-early', 'art-tie-a', 'art-tie-b', 'art-late']);
        expect(store.artifacts.listByChat('chat-b').map((a) => a.id)).toEqual(['art-other']);
        expect(store.artifacts.listByChat('nope')).toEqual([]);
      });

      it("addVersion numbers versions 1, 2, 3 per artifact and takes the artifact's kind and language unless given", () => {
        seedChat(store, 'chat-a');
        store.artifacts.create(artifact({ id: 'art-1', chatId: 'chat-a', kind: 'code', language: 'ts' }));
        store.artifacts.create(artifact({ id: 'art-2', chatId: 'chat-a', kind: 'markdown' }));

        const v1 = store.artifacts.addVersion(version({ id: 'v1', artifactId: 'art-1', messageId: 'not-a-message-yet' }));
        expect(v1).toEqual({
          id: 'v1', artifactId: 'art-1', number: 1, title: 'Notes', content: 'content of v1', kind: 'code', language: 'ts', live: null,
          madeBy: 'model', messageId: 'not-a-message-yet', parentVersionId: null, createdAt: 2000, sourceAttachmentId: null,
        });
        const v2 = store.artifacts.addVersion(version({ id: 'v2', artifactId: 'art-1', kind: 'html', language: null, madeBy: 'user', parentVersionId: 'v1', sourceAttachmentId: 'att-1' }));
        expect(v2).toMatchObject({ number: 2, kind: 'html', language: null, madeBy: 'user', parentVersionId: 'v1', sourceAttachmentId: 'att-1' });
        expect(store.artifacts.addVersion(version({ id: 'v3', artifactId: 'art-1' })).number).toBe(3);
        // Another artifact starts from 1 again, and the artifact's own kind is unchanged by a version's.
        expect(store.artifacts.addVersion(version({ id: 'w1', artifactId: 'art-2' }))).toMatchObject({ number: 1, kind: 'markdown', language: null });
        expect(store.artifacts.get('art-1')!.kind).toBe('code');
        expect(store.artifacts.getVersion('v1')).toEqual(v1);
        expect(store.artifacts.getVersion('v2')).toEqual(v2);
        expect(store.artifacts.getVersion('nope')).toBeNull();
      });

      it('addVersion throws for an artifact that does not exist, and on a duplicate version id', () => {
        seedChat(store, 'chat-a');
        store.artifacts.create(artifact({ id: 'art-1', chatId: 'chat-a' }));
        expect(() => store.artifacts.addVersion(version({ id: 'v1', artifactId: 'nope' }))).toThrow(Error);
        store.artifacts.addVersion(version({ id: 'v1', artifactId: 'art-1', content: 'first' }));
        expect(() => store.artifacts.addVersion(version({ id: 'v1', artifactId: 'art-1', content: 'second' }))).toThrow(Error);
        expect(store.artifacts.versions('art-1').map((v) => [v.number, v.content])).toEqual([[1, 'first']]);
      });

      it("a version's live declaration round-trips, and is null when none was given", () => {
        seedChat(store, 'chat-a');
        store.artifacts.create(artifact({ id: 'art-1', chatId: 'chat-a', kind: 'html' }));
        const live = { calls: [{ id: 'cards', tool: 'mcp__deck__list_cards', args: { board: 'Dev', limit: { $param: 'limit' } }, params: { limit: { type: 'integer' as const, minimum: 1, maximum: 50, default: 10 } } }] };
        store.artifacts.addVersion(version({ id: 'v1', artifactId: 'art-1', live }));
        store.artifacts.addVersion(version({ id: 'v2', artifactId: 'art-1' }));
        expect(store.artifacts.getVersion('v1')!.live).toEqual(live);
        expect(store.artifacts.getVersion('v2')!.live).toBeNull();
        expect(store.artifacts.versionInfos('art-1').map((v) => v.live)).toEqual([live, null]);
      });

      it('versions and versionInfos list oldest number first; infos carry everything but the content', () => {
        seedChat(store, 'chat-a');
        store.artifacts.create(artifact({ id: 'art-1', chatId: 'chat-a' }));
        store.artifacts.create(artifact({ id: 'art-2', chatId: 'chat-a' }));
        // Newer versions made with older clocks (a paired machine's): the number orders them, not the time.
        store.artifacts.addVersion(version({ id: 'v1', artifactId: 'art-1', createdAt: 3000 }));
        store.artifacts.addVersion(version({ id: 'w1', artifactId: 'art-2' }));
        store.artifacts.addVersion(version({ id: 'v2', artifactId: 'art-1', createdAt: 2000 }));
        store.artifacts.addVersion(version({ id: 'v3', artifactId: 'art-1', createdAt: 1000 }));

        const full = store.artifacts.versions('art-1');
        expect(full.map((v) => [v.id, v.number, v.content])).toEqual([['v1', 1, 'content of v1'], ['v2', 2, 'content of v2'], ['v3', 3, 'content of v3']]);
        const infos = store.artifacts.versionInfos('art-1');
        expect(infos).toEqual(full.map(({ content: _content, ...info }) => info));
        for (const info of infos) expect(info).not.toHaveProperty('content');
        expect(store.artifacts.versions('nope')).toEqual([]);
        expect(store.artifacts.versionInfos('nope')).toEqual([]);
      });

      it('what it returns is a copy: changing it changes nothing stored', () => {
        seedChat(store, 'chat-a');
        store.artifacts.create(artifact({ id: 'art-1', chatId: 'chat-a', slug: 'plan' }));
        store.artifacts.addVersion(version({ id: 'v1', artifactId: 'art-1', title: 'Before' }));
        store.artifacts.get('art-1')!.slug = 'changed';
        store.artifacts.listByChat('chat-a')[0]!.slug = 'changed';
        store.artifacts.getVersion('v1')!.title = 'changed';
        store.artifacts.versions('art-1')[0]!.title = 'changed';
        expect(store.artifacts.get('art-1')!.slug).toBe('plan');
        expect(store.artifacts.getVersion('v1')!.title).toBe('Before');
      });

      it("deleting the chat deletes its artifacts and their versions, and leaves another chat's", () => {
        seedChat(store, 'chat-a');
        seedChat(store, 'chat-b');
        store.artifacts.create(artifact({ id: 'art-a', chatId: 'chat-a', slug: 'plan' }));
        store.artifacts.addVersion(version({ id: 'va', artifactId: 'art-a' }));
        store.artifacts.create(artifact({ id: 'art-b', chatId: 'chat-b', slug: 'plan' }));
        store.artifacts.addVersion(version({ id: 'vb', artifactId: 'art-b' }));

        store.chats.delete('chat-a');

        expect(store.artifacts.get('art-a')).toBeNull();
        expect(store.artifacts.bySlug('chat-a', 'plan')).toBeNull();
        expect(store.artifacts.listByChat('chat-a')).toEqual([]);
        expect(store.artifacts.getVersion('va')).toBeNull();
        expect(store.artifacts.versions('art-a')).toEqual([]);
        expect(store.artifacts.versionInfos('art-a')).toEqual([]);
        expect(store.artifacts.get('art-b')).not.toBeNull();
        expect(store.artifacts.getVersion('vb')).not.toBeNull();
        // The id and the slug are free again.
        seedChat(store, 'chat-c');
        expect(() => store.artifacts.create(artifact({ id: 'art-a', chatId: 'chat-c', slug: 'plan' }))).not.toThrow();
        expect(store.artifacts.addVersion(version({ id: 'va', artifactId: 'art-a' })).number).toBe(1);
      });
    });

    describe('media workflows', () => {
      const workflow = (over: Partial<MediaWorkflow> & { id: string }): MediaWorkflow => ({
        name: over.id,
        media: 'image',
        graph: { '1': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 1] } } },
        bindings: { prompt: { nodeId: '1', input: 'text' } },
        builtin: false,
        ...over,
      });

      it('create/get round-trip with its graph, bindings and checkpoint; an unknown id is null', () => {
        const created = store.mediaWorkflows.create(workflow({ id: 'wf-1', name: 'Portrait', media: 'video', checkpoint: 'sdxl.safetensors' }));
        expect(created).toEqual(workflow({ id: 'wf-1', name: 'Portrait', media: 'video', checkpoint: 'sdxl.safetensors' }));
        expect(store.mediaWorkflows.get('wf-1')).toEqual(created);
        expect(store.mediaWorkflows.get('nope')).toBeNull();
        // No checkpoint chosen reads back as none.
        store.mediaWorkflows.create(workflow({ id: 'wf-2' }));
        expect(store.mediaWorkflows.get('wf-2')!.checkpoint).toBeUndefined();
      });

      it('a stored workflow is never builtin, whatever it was created as', () => {
        expect(store.mediaWorkflows.create(workflow({ id: 'wf-1', builtin: true })).builtin).toBe(false);
        expect(store.mediaWorkflows.get('wf-1')!.builtin).toBe(false);
        expect(store.mediaWorkflows.list()[0]!.builtin).toBe(false);
      });

      it('create throws on a duplicate id and keeps the first', () => {
        store.mediaWorkflows.create(workflow({ id: 'wf-1', name: 'First' }));
        expect(() => store.mediaWorkflows.create(workflow({ id: 'wf-1', name: 'Second' }))).toThrow(Error);
        expect(store.mediaWorkflows.list().map((w) => w.name)).toEqual(['First']);
      });

      it('list is every workflow; [] when there are none', () => {
        expect(store.mediaWorkflows.list()).toEqual([]);
        store.mediaWorkflows.create(workflow({ id: 'wf-1', name: 'Alpha' }));
        store.mediaWorkflows.create(workflow({ id: 'wf-2', name: 'Beta' }));
        expect(store.mediaWorkflows.list().map((w) => w.id)).toEqual(['wf-1', 'wf-2']);
      });

      it('update changes what the patch names, returns the row, and throws for an unknown id', () => {
        store.mediaWorkflows.create(workflow({ id: 'wf-1', name: 'Before', checkpoint: 'a.safetensors' }));
        const updated = store.mediaWorkflows.update('wf-1', { name: 'After', bindings: { prompt: { nodeId: '1', input: 'text' }, seed: { nodeId: '3', input: 'seed' } } });
        expect(updated).toMatchObject({ id: 'wf-1', name: 'After', media: 'image', checkpoint: 'a.safetensors', builtin: false });
        expect(updated.bindings).toEqual({ prompt: { nodeId: '1', input: 'text' }, seed: { nodeId: '3', input: 'seed' } });
        expect(store.mediaWorkflows.get('wf-1')).toEqual(updated);
        expect(() => store.mediaWorkflows.update('nope', { name: 'x' })).toThrow(Error);
        expect(store.mediaWorkflows.get('nope')).toBeNull();
      });

      it('delete removes it; deleting an unknown id does nothing', () => {
        store.mediaWorkflows.create(workflow({ id: 'wf-1' }));
        store.mediaWorkflows.create(workflow({ id: 'wf-2' }));
        store.mediaWorkflows.delete('wf-1');
        expect(store.mediaWorkflows.get('wf-1')).toBeNull();
        expect(store.mediaWorkflows.list().map((w) => w.id)).toEqual(['wf-2']);
        expect(() => store.mediaWorkflows.delete('nope')).not.toThrow();
      });

      it('what it returns is a copy: changing it changes nothing stored', () => {
        store.mediaWorkflows.create(workflow({ id: 'wf-1' }));
        store.mediaWorkflows.get('wf-1')!.graph['1']!.inputs['text'] = 'changed';
        store.mediaWorkflows.list()[0]!.name = 'changed';
        expect(store.mediaWorkflows.get('wf-1')).toEqual(workflow({ id: 'wf-1' }));
      });
    });

    describe('remote sessions', () => {
      const session = (over: Partial<RemoteSession> & { id: string }): RemoteSession => ({
        tokenHash: `hash-of-${over.id}`, createdAt: 1000, lastSeenAt: 1000, expiresAt: 9000, remember: false, epoch: 'epoch-1', address: null, deviceLabel: 'Chrome on Android', ...over,
      });

      it('insert then get, by id and by token hash; unknown ones are null', () => {
        const s = session({ id: 's1', remember: true, address: '192.168.1.20' });
        store.remoteSessions.insert(s);
        expect(store.remoteSessions.get('s1')).toEqual(s);
        expect(store.remoteSessions.byTokenHash('hash-of-s1')).toEqual(s);
        expect(store.remoteSessions.get('nope')).toBeNull();
        expect(store.remoteSessions.byTokenHash('nope')).toBeNull();
        // The id is not the token hash.
        expect(store.remoteSessions.byTokenHash('s1')).toBeNull();
        store.remoteSessions.insert(session({ id: 's2' }));
        expect(store.remoteSessions.get('s2')).toMatchObject({ remember: false, address: null });
      });

      it('insert throws on a duplicate id or a duplicate token hash, and keeps the first', () => {
        store.remoteSessions.insert(session({ id: 's1', deviceLabel: 'First' }));
        expect(() => store.remoteSessions.insert(session({ id: 's1', tokenHash: 'another', deviceLabel: 'Second' }))).toThrow(Error);
        expect(() => store.remoteSessions.insert(session({ id: 's2', tokenHash: 'hash-of-s1', deviceLabel: 'Third' }))).toThrow(Error);
        expect(store.remoteSessions.count()).toBe(1);
        expect(store.remoteSessions.byTokenHash('hash-of-s1')!.deviceLabel).toBe('First');
        expect(store.remoteSessions.get('s2')).toBeNull();
      });

      it('list is oldest first, ties in the order signed in; count is how many', () => {
        expect(store.remoteSessions.list()).toEqual([]);
        expect(store.remoteSessions.count()).toBe(0);
        store.remoteSessions.insert(session({ id: 's-late', createdAt: 3000 }));
        store.remoteSessions.insert(session({ id: 's-tie-z', createdAt: 2000 }));
        store.remoteSessions.insert(session({ id: 's-tie-a', createdAt: 2000 }));
        store.remoteSessions.insert(session({ id: 's-early', createdAt: 1000 }));
        expect(store.remoteSessions.list().map((s) => s.id)).toEqual(['s-early', 's-tie-z', 's-tie-a', 's-late']);
        expect(store.remoteSessions.count()).toBe(4);
      });

      it('touch moves lastSeenAt and nothing else; an unknown id is left alone', () => {
        store.remoteSessions.insert(session({ id: 's1' }));
        store.remoteSessions.touch('s1', 5000);
        expect(store.remoteSessions.get('s1')).toEqual(session({ id: 's1', lastSeenAt: 5000 }));
        expect(() => store.remoteSessions.touch('nope', 5000)).not.toThrow();
        expect(store.remoteSessions.get('nope')).toBeNull();
        expect(store.remoteSessions.count()).toBe(1);
      });

      it('delete says whether there was a row, and the token no longer signs in', () => {
        store.remoteSessions.insert(session({ id: 's1' }));
        store.remoteSessions.insert(session({ id: 's2' }));
        expect(store.remoteSessions.delete('s1')).toBe(true);
        expect(store.remoteSessions.delete('s1')).toBe(false);
        expect(store.remoteSessions.delete('nope')).toBe(false);
        expect(store.remoteSessions.get('s1')).toBeNull();
        expect(store.remoteSessions.byTokenHash('hash-of-s1')).toBeNull();
        expect(store.remoteSessions.list().map((s) => s.id)).toEqual(['s2']);
        // Its id and token hash are free again.
        expect(() => store.remoteSessions.insert(session({ id: 's1' }))).not.toThrow();
      });

      it('what it returns is a copy: changing it changes nothing stored', () => {
        const given = session({ id: 's1' });
        store.remoteSessions.insert(given);
        given.deviceLabel = 'changed';
        store.remoteSessions.get('s1')!.deviceLabel = 'changed';
        store.remoteSessions.byTokenHash('hash-of-s1')!.deviceLabel = 'changed';
        store.remoteSessions.list()[0]!.deviceLabel = 'changed';
        expect(store.remoteSessions.get('s1')!.deviceLabel).toBe('Chrome on Android');
      });
    });

    describe('push subscriptions', () => {
      const session = (id: string, createdAt = 1000): RemoteSession => ({
        id, tokenHash: `hash-of-${id}`, createdAt, lastSeenAt: createdAt, expiresAt: 9000, remember: false, epoch: 'epoch-1', address: null, deviceLabel: 'Chrome on Android',
      });
      const subscription = (over: Partial<PushSubscriptionRecord> & { sessionId: string }): PushSubscriptionRecord => ({
        endpoint: `https://push.example/${over.sessionId}`, p256dh: 'key', auth: 'secret', prefs: { approvals: true, replies: false, scheduled: true }, createdAt: 2000, updatedAt: 2000, ...over,
      });

      it('put then bySession; a session with none is null', () => {
        store.remoteSessions.insert(session('s1'));
        const sub = subscription({ sessionId: 's1' });
        store.pushSubscriptions.put(sub);
        expect(store.pushSubscriptions.bySession('s1')).toEqual(sub);
        expect(store.pushSubscriptions.bySession('nope')).toBeNull();
        expect(store.pushSubscriptions.list()).toEqual([sub]);
      });

      it('put throws for a session that does not exist, and stores nothing', () => {
        expect(() => store.pushSubscriptions.put(subscription({ sessionId: 'nope' }))).toThrow(Error);
        expect(store.pushSubscriptions.list()).toEqual([]);
      });

      it("a second put for the session replaces its endpoint, keys and prefs, and keeps when it first subscribed", () => {
        store.remoteSessions.insert(session('s1'));
        store.pushSubscriptions.put(subscription({ sessionId: 's1' }));
        store.pushSubscriptions.put(subscription({
          sessionId: 's1', endpoint: 'https://push.example/renewed', p256dh: 'key-2', auth: 'secret-2', prefs: { approvals: false, replies: true, scheduled: false }, createdAt: 7000, updatedAt: 7000,
        }));
        expect(store.pushSubscriptions.list()).toHaveLength(1);
        expect(store.pushSubscriptions.bySession('s1')).toEqual({
          sessionId: 's1', endpoint: 'https://push.example/renewed', p256dh: 'key-2', auth: 'secret-2', prefs: { approvals: false, replies: true, scheduled: false }, createdAt: 2000, updatedAt: 7000,
        });
      });

      it('an endpoint held by another session moves to the one that puts it', () => {
        store.remoteSessions.insert(session('s1'));
        store.remoteSessions.insert(session('s2'));
        store.pushSubscriptions.put(subscription({ sessionId: 's1', endpoint: 'https://push.example/shared' }));
        store.pushSubscriptions.put(subscription({ sessionId: 's2', endpoint: 'https://push.example/shared' }));
        expect(store.pushSubscriptions.bySession('s1')).toBeNull();
        expect(store.pushSubscriptions.bySession('s2')!.endpoint).toBe('https://push.example/shared');
        expect(store.pushSubscriptions.list().map((s) => s.sessionId)).toEqual(['s2']);
      });

      it('list is oldest first, ties in the order subscribed', () => {
        for (const id of ['s1', 's2', 's3', 's4']) store.remoteSessions.insert(session(id));
        store.pushSubscriptions.put(subscription({ sessionId: 's1', createdAt: 3000 }));
        store.pushSubscriptions.put(subscription({ sessionId: 's4', createdAt: 2000 }));
        store.pushSubscriptions.put(subscription({ sessionId: 's2', createdAt: 2000 }));
        store.pushSubscriptions.put(subscription({ sessionId: 's3', createdAt: 1000 }));
        expect(store.pushSubscriptions.list().map((s) => s.sessionId)).toEqual(['s3', 's4', 's2', 's1']);
      });

      it('deleteBySession and deleteByEndpoint say whether there was a row', () => {
        store.remoteSessions.insert(session('s1'));
        store.remoteSessions.insert(session('s2'));
        store.pushSubscriptions.put(subscription({ sessionId: 's1' }));
        store.pushSubscriptions.put(subscription({ sessionId: 's2' }));
        expect(store.pushSubscriptions.deleteBySession('s1')).toBe(true);
        expect(store.pushSubscriptions.deleteBySession('s1')).toBe(false);
        expect(store.pushSubscriptions.deleteBySession('nope')).toBe(false);
        expect(store.pushSubscriptions.deleteByEndpoint('https://push.example/s2')).toBe(true);
        expect(store.pushSubscriptions.deleteByEndpoint('https://push.example/s2')).toBe(false);
        expect(store.pushSubscriptions.list()).toEqual([]);
        // The sessions themselves are untouched.
        expect(store.remoteSessions.count()).toBe(2);
      });

      it("signing a session out deletes its subscription, and leaves another session's", () => {
        store.remoteSessions.insert(session('s1'));
        store.remoteSessions.insert(session('s2'));
        store.pushSubscriptions.put(subscription({ sessionId: 's1' }));
        store.pushSubscriptions.put(subscription({ sessionId: 's2' }));
        store.remoteSessions.delete('s1');
        expect(store.pushSubscriptions.bySession('s1')).toBeNull();
        expect(store.pushSubscriptions.list().map((s) => s.sessionId)).toEqual(['s2']);
      });

      it('what it returns is a copy: changing it changes nothing stored', () => {
        store.remoteSessions.insert(session('s1'));
        const given = subscription({ sessionId: 's1' });
        store.pushSubscriptions.put(given);
        given.prefs.replies = true;
        store.pushSubscriptions.bySession('s1')!.prefs.replies = true;
        store.pushSubscriptions.list()[0]!.prefs.replies = true;
        expect(store.pushSubscriptions.bySession('s1')!.prefs).toEqual({ approvals: true, replies: false, scheduled: true });
      });
    });

    describe('job chats', () => {
      it('a chat that was never added has no folder and no app knowledge', () => {
        seedChat(store, 'chat-a');
        expect(store.jobChats.folderFor('chat-a')).toBeNull();
        expect(store.jobChats.appContextFor('chat-a')).toBe(false);
        expect(store.jobChats.folderFor('nope')).toBeNull();
        expect(store.jobChats.appContextFor('nope')).toBe(false);
      });

      it("add holds the chat to its folder, without its app's knowledge unless asked", () => {
        seedChat(store, 'chat-a');
        seedChat(store, 'chat-b');
        seedChat(store, 'chat-c');
        store.jobChats.add('chat-a', 'E:\\Jobs\\a');
        store.jobChats.add('chat-b', '/jobs/b', { appContext: true });
        store.jobChats.add('chat-c', '/jobs/c', { appContext: false });
        expect(store.jobChats.folderFor('chat-a')).toBe('E:\\Jobs\\a');
        expect(store.jobChats.appContextFor('chat-a')).toBe(false);
        expect(store.jobChats.folderFor('chat-b')).toBe('/jobs/b');
        expect(store.jobChats.appContextFor('chat-b')).toBe(true);
        expect(store.jobChats.appContextFor('chat-c')).toBe(false);
      });

      it("a job chat held to no folder ('') is still a job chat, not an ordinary one", () => {
        seedChat(store, 'chat-a');
        store.jobChats.add('chat-a', '');
        expect(store.jobChats.folderFor('chat-a')).toBe('');
      });

      it('adding a chat again replaces its folder and its app knowledge', () => {
        seedChat(store, 'chat-a');
        store.jobChats.add('chat-a', '/jobs/first', { appContext: true });
        store.jobChats.add('chat-a', '/jobs/second');
        expect(store.jobChats.folderFor('chat-a')).toBe('/jobs/second');
        expect(store.jobChats.appContextFor('chat-a')).toBe(false);
      });

      it('remove makes it an ordinary chat again; removing one that was never added does nothing', () => {
        seedChat(store, 'chat-a');
        seedChat(store, 'chat-b');
        store.jobChats.add('chat-a', '/jobs/a', { appContext: true });
        store.jobChats.add('chat-b', '/jobs/b');
        store.jobChats.remove('chat-a');
        expect(store.jobChats.folderFor('chat-a')).toBeNull();
        expect(store.jobChats.appContextFor('chat-a')).toBe(false);
        expect(store.jobChats.folderFor('chat-b')).toBe('/jobs/b');
        expect(() => store.jobChats.remove('nope')).not.toThrow();
      });

      it("a job chat's row outlives its chat: a chat made again under the same id is still held to the folder", () => {
        // The table has no foreign key to the chat (migration 051): the row stays until it is removed.
        seedChat(store, 'chat-a');
        store.jobChats.add('chat-a', '/jobs/a');
        store.chats.delete('chat-a');
        expect(store.jobChats.folderFor('chat-a')).toBe('/jobs/a');
        // And a chat need not exist yet to be marked: the mark is made before the chat's first turn.
        store.jobChats.add('chat-later', '/jobs/later');
        expect(store.jobChats.folderFor('chat-later')).toBe('/jobs/later');
      });
    });

    describe('update / delete semantics shared across the simple repos', () => {
      // Exercised via `connections` as a representative of the simple,
      // non-tree repos (models/profiles/attachments/usage/mcpServers/grants/
      // audit all share this same InMemoryCrudRepo-backed behaviour). This
      // is the exact policy documented at the top of fakes.ts -- it was
      // previously only documented, never asserted, which is precisely the
      // drift the shared contract exists to catch: a SQLite adapter (Task 9)
      // that throws a different shape on a missing-id update, or throws
      // instead of no-op-ing on a missing-id delete, or accepts a duplicate
      // id silently, must fail these.

      it('create throws on a duplicate id', () => {
        store.connections.create(makeConnection({ id: 'conn-a' }));

        expect(() => store.connections.create(makeConnection({ id: 'conn-a' }))).toThrow(Error);
      });

      it('update persists a patch and returns the updated entity', () => {
        store.connections.create(makeConnection({ id: 'conn-a', name: 'Before' }));

        const updated = store.connections.update('conn-a', { name: 'After' });

        expect(updated.name).toBe('After');
        expect(store.connections.get('conn-a')?.name).toBe('After');
      });

      it('update throws when the id does not exist', () => {
        expect(() => store.connections.update('does-not-exist', { name: 'x' })).toThrow(Error);
      });

      it('delete removes the entity so a subsequent get returns null', () => {
        store.connections.create(makeConnection({ id: 'conn-a' }));

        store.connections.delete('conn-a');

        expect(store.connections.get('conn-a')).toBeNull();
      });

      it('delete is a no-op when the id does not exist (idempotent)', () => {
        expect(() => store.connections.delete('does-not-exist')).not.toThrow();
        expect(store.connections.get('does-not-exist')).toBeNull();
      });
    });
  });
}
