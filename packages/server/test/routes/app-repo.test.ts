import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { TurnRunner } from '@otherbench/core/domain/turn.js';
import { FakeChatEngine, FakeSecretStore, InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { App } from '@otherbench/core/ports/store.js';
import type { AppRepoState, GitRemotesView } from '@otherbench/core/types/code.js';
import { createBlobStore } from '@otherbench/store-sqlite/blob-store.js';
import { createApp } from '../../src/app.js';
import { githubService, type Runner } from '../../src/code/github.js';
import type { Container } from '../../src/container.js';
import type { RunResult } from '../../src/code/process.js';
import { forwardedApi } from '../../src/peer/forward.js';
import { AppEventBus, withStoreEvents } from '../../src/stream/events.js';
import { StreamRegistry } from '../../src/stream/registry.js';

/**
 * App repos and the Git tab's routes (spec 2026-12-08-git-tab-design): real git in temp folders, cloning from a
 * bare repo on disk (which only a test's container allows), and gh through a fake runner.
 */

const hasGit = spawnSync('git', ['--version']).status === 0;
const made: string[] = [];

function tmp(prefix = 'ob-apprepo-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}
function g(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
}
function identity(dir: string): void {
  g(dir, 'config', 'user.email', 't@example.com');
  g(dir, 'config', 'user.name', 'T');
  g(dir, 'config', 'commit.gpgsign', 'false');
}
/** A repo with one commit on main. */
function repo(): string {
  const dir = tmp('ob-apprepo-src-');
  g(dir, 'init', '-q', '-b', 'main');
  identity(dir);
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  g(dir, 'add', '-A');
  g(dir, 'commit', '-q', '-m', 'first');
  return dir;
}
function bare(): string {
  const dir = join(tmp(), 'origin.git');
  execFileSync('git', ['clone', '-q', '--bare', repo(), dir]);
  return dir;
}

afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

let container: Container;
let store: InMemoryStore;
let ghCalls: { args: string[]; input?: string }[];
let ghAnswer: string;

beforeEach(() => {
  store = new InMemoryStore('node-pc');
  const engine = new FakeChatEngine([]);
  const turnRunner = new TurnRunner(store, engine);
  const bus = new AppEventBus();
  ghCalls = [];
  ghAnswer = '[]';
  const run: Runner = async (args, input): Promise<RunResult> => {
    ghCalls.push({ args, ...(input !== undefined ? { input } : {}) });
    return { code: 0, stdout: ghAnswer, stderr: '', timedOut: false, truncated: false };
  };
  container = {
    store: withStoreEvents(store, bus),
    secrets: new FakeSecretStore(),
    engine,
    registry: {} as never,
    toolProvider: {} as never,
    mcpManager: {} as never,
    turnRunner,
    streamRegistry: new StreamRegistry(turnRunner, store),
    blobStore: createBlobStore(join(tmp('ob-apprepo-data-'), 'attachments')),
    events: bus,
    github: githubService(run),
    allowLocalRemotes: true,
    close: () => {},
  };
});

function send(method: string, path: string, body?: unknown): Promise<Response> {
  return Promise.resolve(
    createApp(container).request(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  );
}
async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.json()) as T;
}
function newApp(id: string, folder: string | null, over: Partial<App> = {}): App {
  return store.apps.create({ id, name: id, ...(folder === null ? {} : { workspaceRoot: folder }), ...over });
}

describe('the peer listener', () => {
  it('has none of the repo routes', async () => {
    newApp('a1', tmp(), { githubRepo: 'o/r' });
    const api = forwardedApi(container);
    for (const path of ['/apps/a1/runs', '/apps/a1/runs/1', '/apps/a1/git/branch-list', '/apps/a1/releases', '/apps/a1/repo', '/apps/a1/git/log', '/apps/a1/git/stats', '/apps/a1/git/remotes', '/apps/a1/prs', '/apps/a1/discussions', '/apps/a1/github-stats']) {
      expect((await api.request(path, {}, { peerNodeId: 'node-laptop' })).status, path).toBe(404);
    }
    for (const path of ['/apps/a1/discussions/1/reply', '/apps/a1/repo/clone-cancel', '/apps/a1/git/branch-delete', '/apps/a1/runs/1/rerun', '/apps/a1/repo/clone', '/apps/a1/repo/record', '/apps/a1/repo/apply', '/apps/a1/repo/init', '/apps/a1/git/fetch', '/apps/a1/prs', '/apps/a1/prs/1/merge', '/apps/a1/issues']) {
      const res = await api.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, { peerNodeId: 'node-laptop' });
      expect(res.status, path).toBe(404);
    }
  });
});

describe.skipIf(!hasGit)('recording remotes', () => {
  it('a new app records its folder’s remotes, without their credentials, and fills in the GitHub repo', async () => {
    const dir = repo();
    g(dir, 'remote', 'add', 'origin', 'https://me:secret@git.example.com/me/x.git');
    g(dir, 'remote', 'add', 'github', 'git@github.com:o/r.git');
    const created = await json<App>(await send('POST', '/api/apps', { name: 'X', workspacePath: dir }));
    expect(created.remotes).toEqual([
      { name: 'github', url: 'git@github.com:o/r.git' },
      { name: 'origin', url: 'https://git.example.com/me/x.git' },
    ]);
    expect(created.githubRepo).toBe('o/r');
    expect(JSON.stringify(store.apps.get(created.id))).not.toContain('secret');
  });

  it('GET /repo says a repo whose remotes match, and how one differs', async () => {
    const dir = repo();
    g(dir, 'remote', 'add', 'origin', 'https://git.example.com/me/x.git');
    newApp('a1', dir, { remotes: [{ name: 'origin', url: 'https://git.example.com/me/x.git' }] });
    let state = await json<AppRepoState>(await send('GET', '/api/apps/a1/repo'));
    expect(state).toMatchObject({ cloneRemote: 'origin', cloning: false, folder: { state: 'repo', differs: [] } });

    store.apps.update('a1', {
      remotes: [
        { name: 'origin', url: 'https://other.example.com/me/x.git' },
        { name: 'github', url: 'git@github.com:o/r.git' },
      ],
    });
    state = await json<AppRepoState>(await send('GET', '/api/apps/a1/repo'));
    expect(state.folder).toMatchObject({
      state: 'repo',
      differs: [
        { name: 'origin', kind: 'url-differs' },
        { name: 'github', kind: 'missing-here' },
      ],
    });
  });

  it('apply fixes the folder to match, and record takes the folder’s remotes instead', async () => {
    const dir = repo();
    g(dir, 'remote', 'add', 'origin', 'https://old.example.com/me/x.git');
    g(dir, 'remote', 'add', 'fork', 'https://git.example.com/fork/x.git');
    newApp('a1', dir, { remotes: [{ name: 'origin', url: 'https://git.example.com/me/x.git' }], cloneRemote: 'origin' });

    // Without naming it, an address the folder already has is left alone: stored remotes can arrive by sync.
    expect(await json(await send('POST', '/api/apps/a1/repo/apply', {}))).toMatchObject({ added: [], changed: [] });
    expect(g(dir, 'remote', 'get-url', 'origin').trim()).toBe('https://old.example.com/me/x.git');
    // Nor when the stored address is no longer the one the card showed.
    const stale = await send('POST', '/api/apps/a1/repo/apply', { change: [{ name: 'origin', to: 'https://shown-earlier.example.com/me/x.git' }] });
    expect(stale.status).toBe(409);
    expect((await json(stale)).error).toMatch(/has changed since it was shown/);
    expect(g(dir, 'remote', 'get-url', 'origin').trim()).toBe('https://old.example.com/me/x.git');
    expect((await send('POST', '/api/apps/a1/repo/apply', { change: 'origin' })).status).toBe(400);

    const applied = await json<{ added: string[]; changed: string[]; repo: AppRepoState }>(
      await send('POST', '/api/apps/a1/repo/apply', { change: [{ name: 'origin', to: 'https://git.example.com/me/x.git' }] })
    );
    expect(applied).toMatchObject({ added: [], changed: ['origin'] });
    // The folder's extra remote is still there, and still reported as not stored.
    expect(applied.repo.folder).toMatchObject({ differs: [{ name: 'fork', kind: 'not-stored' }] });

    const recorded = await json<{ app: App; repo: AppRepoState; skipped: string[] }>(await send('POST', '/api/apps/a1/repo/record', {}));
    expect(recorded.app.remotes?.map((r) => r.name)).toEqual(['fork', 'origin']);
    expect(recorded.app.cloneRemote).toBe('origin');
    expect(recorded.repo.folder).toMatchObject({ differs: [] });
  });

  it('takes remotes typed in the app form, on create and on save, and does not read the folder over them', async () => {
    const dir = repo();
    g(dir, 'remote', 'add', 'origin', 'https://folder.example.com/me/x.git');
    const typed = [
      { name: 'origin', url: 'https://git.example.com/me/x.git' },
      { name: 'github', url: ' git@github.com:o/r.git ' },
    ];
    const created = await json<App>(await send('POST', '/api/apps', { name: 'X', workspacePath: dir, remotes: typed }));
    expect(created.remotes).toEqual([
      { name: 'origin', url: 'https://git.example.com/me/x.git' },
      { name: 'github', url: 'git@github.com:o/r.git' },
    ]);
    // The folder still has its own origin, so the Git tab will offer to settle the difference.
    expect((await json<AppRepoState>(await send('GET', `/api/apps/${created.id}/repo`))).folder).toMatchObject({
      differs: [
        { name: 'origin', kind: 'url-differs' },
        { name: 'github', kind: 'missing-here' },
      ],
    });

    await send('PATCH', `/api/apps/${created.id}`, { cloneRemote: 'github' });
    const saved = await json<App>(await send('PATCH', `/api/apps/${created.id}`, { remotes: [{ name: 'origin', url: 'ssh://git@git.example.com/me/x.git' }] }));
    expect(saved.remotes).toEqual([{ name: 'origin', url: 'ssh://git@git.example.com/me/x.git' }]);
    // The remote a clone started from was taken out, so it goes back to the default.
    expect(saved.cloneRemote).toBeNull();
    // Clearing them all is allowed, and nothing is read back from the folder behind the user's back.
    expect((await json<App>(await send('PATCH', `/api/apps/${created.id}`, { remotes: [] }))).remotes).toEqual([]);
  });

  it('refuses a typed remote that could not safely reach git, saying which and why', async () => {
    newApp('a1', repo());
    const bad: [unknown, RegExp][] = [
      [[{ name: 'origin', url: 'https://me:secret@git.example.com/me/x.git' }], /no password or token/],
      [[{ name: 'origin', url: 'ext::sh -c x' }], /must be https/],
      [[{ name: 'origin', url: 'http://git.example.com/me/x.git' }], /must be https/],
      [[{ name: '--upload-pack=x', url: 'https://git.example.com/me/x.git' }], /not a name a git remote can have/],
      [[{ name: 'origin', url: 'https://a.example.com/x' }, { name: 'origin', url: 'https://b.example.com/x' }], /two remotes called "origin"/],
      [[{ name: 'origin' }], /list of \{ name, url \}/],
      ['origin', /list of \{ name, url \}/],
      [Array.from({ length: 9 }, (_, i) => ({ name: `r${i}`, url: 'https://git.example.com/me/x.git' })), /at most 8/],
    ];
    for (const [remotes, why] of bad) {
      const res = await send('PATCH', '/api/apps/a1', { remotes });
      expect(res.status, JSON.stringify(remotes)).toBe(400);
      expect((await json(res)).error, JSON.stringify(remotes)).toMatch(why);
    }
    expect(store.apps.get('a1')?.remotes).toEqual([]);
    expect((await send('POST', '/api/apps', { name: 'Y', workspacePath: repo(), remotes: [{ name: 'origin', url: 'file:///etc' }] })).status).toBe(400);
  });

  it('detect-repo answers the folder’s remotes without their credentials, for the New app form', async () => {
    const dir = repo();
    g(dir, 'remote', 'add', 'origin', 'https://me:secret@git.example.com/me/x.git');
    const found = await json<{ isRepo: boolean; remotes: { name: string; url: string }[] }>(await send('GET', `/api/apps/detect-repo?path=${encodeURIComponent(dir)}`));
    expect(found).toMatchObject({ isRepo: true, remotes: [{ name: 'origin', url: 'https://git.example.com/me/x.git' }] });
    const plain = await json<{ isRepo: boolean; remotes: unknown[] }>(await send('GET', `/api/apps/detect-repo?path=${encodeURIComponent(tmp())}`));
    expect(plain).toMatchObject({ isRepo: false, remotes: [] });
  });

  it('record with onlyIfNone leaves an app that already has remotes alone', async () => {
    const dir = repo();
    g(dir, 'remote', 'add', 'origin', 'https://git.example.com/me/x.git');
    const stored = [{ name: 'origin', url: 'https://kept.example.com/me/x.git' }];
    newApp('a1', dir, { remotes: stored });
    await send('POST', '/api/apps/a1/repo/record', { onlyIfNone: true });
    expect(store.apps.get('a1')?.remotes).toEqual(stored);
    newApp('a2', dir);
    await send('POST', '/api/apps/a2/repo/record', { onlyIfNone: true });
    expect(store.apps.get('a2')?.remotes).toEqual([{ name: 'origin', url: 'https://git.example.com/me/x.git' }]);
  });

  it('record on a folder that is no repo is a 409 not-a-repo', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'x.txt'), 'x');
    newApp('a1', dir);
    const res = await send('POST', '/api/apps/a1/repo/record', {});
    expect(res.status).toBe(409);
    expect((await json(res)).code).toBe('not-a-repo');
  });

  it('a token in the folder’s own remote is not a difference, and Fix this folder leaves it in place', async () => {
    const dir = repo();
    g(dir, 'remote', 'add', 'origin', 'https://me:s3cret-token@git.example.com/me/x.git');
    g(dir, 'remote', 'add', 'legacy', 'http://old.example.com/me/x.git');
    newApp('a1', dir, {
      remotes: [
        { name: 'origin', url: 'https://git.example.com/me/x.git' },
        { name: 'legacy', url: 'https://new.example.com/me/x.git' },
        { name: 'github', url: 'git@github.com:o/r.git' },
      ],
    });
    const state = await json<AppRepoState>(await send('GET', '/api/apps/a1/repo'));
    // Only the remote that is really missing is reported; the http:// one is the folder's own and isn't "missing".
    expect(state.folder).toMatchObject({ differs: [{ name: 'github', kind: 'missing-here' }] });
    expect(JSON.stringify(state)).not.toContain('s3cret-token');
    const applied = await json<{ added: string[]; changed: string[] }>(await send('POST', '/api/apps/a1/repo/apply', {}));
    expect(applied).toMatchObject({ added: ['github'], changed: [] });
    expect(g(dir, 'remote', 'get-url', 'origin').trim()).toBe('https://me:s3cret-token@git.example.com/me/x.git');
    expect(g(dir, 'remote', 'get-url', 'legacy').trim()).toBe('http://old.example.com/me/x.git');
  });

  it('a synced remote that may not reach git is neither shown nor used', async () => {
    const dir = repo();
    newApp('a1', dir, {
      remotes: [
        { name: 'origin', url: 'ext::sh -c "touch pwned"' },
        { name: '--upload-pack=x', url: 'https://github.com/o/r.git' },
        { name: 'ok', url: 'https://github.com/o/r.git' },
      ],
    });
    const state = await json<AppRepoState>(await send('GET', '/api/apps/a1/repo'));
    expect(state.remotes).toEqual([{ name: 'ok', url: 'https://github.com/o/r.git' }]);
    expect(state.cloneRemote).toBe('ok');
  });

  it('PATCH takes a cloneRemote the app has, and refuses one it lacks', async () => {
    newApp('a1', repo(), {
      remotes: [
        { name: 'origin', url: 'https://git.example.com/me/x.git' },
        { name: 'github', url: 'git@github.com:o/r.git' },
      ],
    });
    expect((await json<App>(await send('PATCH', '/api/apps/a1', { cloneRemote: 'github' }))).cloneRemote).toBe('github');
    expect((await send('PATCH', '/api/apps/a1', { cloneRemote: 'nope' })).status).toBe(400);
    expect((await json<App>(await send('PATCH', '/api/apps/a1', { cloneRemote: null }))).cloneRemote).toBeNull();
  });
});

describe.skipIf(!hasGit)('setting a folder up', () => {
  it('clones into the app’s missing folder and adds the other remotes', async () => {
    const origin = bare();
    const target = join(tmp(), 'swarf');
    newApp('a1', target, {
      remotes: [
        { name: 'github', url: 'git@github.com:o/swarf.git' },
        { name: 'origin', url: origin },
      ],
    });
    let state = await json<AppRepoState>(await send('GET', '/api/apps/a1/repo'));
    expect(state.folder).toEqual({ state: 'empty', root: target });
    expect(state.cloneRemote).toBe('origin');

    const res = await send('POST', '/api/apps/a1/repo/clone', {});
    expect(res.status).toBe(200);
    const cloned = await json<{ repo: AppRepoState; app: App }>(res);
    expect(existsSync(join(target, 'a.txt'))).toBe(true);
    expect(cloned.repo.folder).toMatchObject({ state: 'repo', differs: [] });
    expect(cloned.app.workspaceStatus).toMatchObject({ status: 'ok' });
    state = await json<AppRepoState>(await send('GET', '/api/apps/a1/repo'));
    expect(state.cloning).toBe(false);

    // A second clone has nowhere to land.
    const again = await send('POST', '/api/apps/a1/repo/clone', {});
    expect(again.status).toBe(409);
    expect((await json(again)).error).toMatch(/already has files/);
  }, 60_000);

  it('there is nothing to cancel when no clone is running, and the state says so', async () => {
    newApp('a1', join(tmp(), 'nothing'), { remotes: [{ name: 'origin', url: 'https://git.example.com/me/x.git' }] });
    const res = await send('POST', '/api/apps/a1/repo/clone-cancel', {});
    expect(res.status).toBe(409);
    expect((await json(res)).error).toMatch(/No clone of this app is running/);
    expect(await json<AppRepoState>(await send('GET', '/api/apps/a1/repo'))).toMatchObject({ cloning: false, cloneProgress: null });
    expect((await send('POST', '/api/apps/nope/repo/clone-cancel', {})).status).toBe(404);
  });

  it('an app with no remotes stored has nothing to clone', async () => {
    newApp('a1', join(tmp(), 'nothing'));
    const res = await send('POST', '/api/apps/a1/repo/clone', {});
    expect(res.status).toBe(409);
    expect((await json(res)).code).toBe('no-remotes');
  });

  it('a clone for a location with no path here asks where it is, lands inside it and maps the location', async () => {
    const origin = bare();
    store.locations.create({ id: 'loc-code', name: 'Code' });
    store.locations.setPath({ locationId: 'loc-code', nodeId: 'node-laptop', path: 'D:\\Code' });
    store.apps.create({ id: 'a1', name: 'swarf', workspace: { kind: 'location', locationId: 'loc-code', subpath: 'apps/swarf' }, remotes: [{ name: 'origin', url: origin }] });

    const state = await json<AppRepoState>(await send('GET', '/api/apps/a1/repo'));
    expect(state.folder).toEqual({ state: 'needs-location', locationId: 'loc-code', locationName: 'Code', subpath: 'apps/swarf' });
    expect((await send('POST', '/api/apps/a1/repo/clone', {})).status).toBe(400);
    expect((await send('POST', '/api/apps/a1/repo/clone', { locationPath: join(tmp(), 'not-there') })).status).toBe(400);

    const root = tmp('ob-apprepo-loc-');
    const res = await send('POST', '/api/apps/a1/repo/clone', { locationPath: root });
    expect(res.status).toBe(200);
    expect(existsSync(join(root, 'apps', 'swarf', 'a.txt'))).toBe(true);
    expect(store.locations.pathsForNode('node-pc')).toEqual([{ locationId: 'loc-code', nodeId: 'node-pc', path: root }]);
    // The other machine's path is untouched.
    expect(store.locations.pathsForNode('node-laptop')).toEqual([{ locationId: 'loc-code', nodeId: 'node-laptop', path: 'D:\\Code' }]);
  }, 60_000);

  it('refuses to clone into a location folder that another machine filled in for this one', async () => {
    const root = tmp('ob-apprepo-synced-');
    store.locations.create({ id: 'loc-code', name: 'Code' });
    store.locations.setPath({ locationId: 'loc-code', nodeId: 'node-pc', path: root });
    // As sync leaves it: this machine's path is there, but it was never set on this machine.
    (store.locations as unknown as { pathsSetHere: () => never[] }).pathsSetHere = () => [];
    store.apps.create({ id: 'a1', name: 'x', workspace: { kind: 'location', locationId: 'loc-code', subpath: 'swarf' }, remotes: [{ name: 'origin', url: bare() }] });
    const res = await send('POST', '/api/apps/a1/repo/clone', {});
    expect(res.status).toBe(409);
    expect((await json(res)).error).toMatch(/Set it once in Settings/);
    expect(existsSync(join(root, 'swarf'))).toBe(false);
  });

  it('a location subfolder that climbs out is refused and nothing is cloned or mapped', async () => {
    store.locations.create({ id: 'loc-code', name: 'Code' });
    store.apps.create({ id: 'a1', name: 'x', workspace: { kind: 'location', locationId: 'loc-code', subpath: '../escaped' }, remotes: [{ name: 'origin', url: bare() }] });
    const root = join(tmp(), 'inner');
    mkdirSync(root);
    const res = await send('POST', '/api/apps/a1/repo/clone', { locationPath: root });
    expect(res.status).toBe(400);
    expect((await json(res)).code).toBe('bad-path');
    expect(existsSync(join(root, '..', 'escaped'))).toBe(false);
    expect(store.locations.pathsForNode('node-pc')).toEqual([]);
  });

  it('a clone of an app bound to another machine’s folder goes under a folder here and makes a shared location', async () => {
    const origin = bare();
    store.apps.create({ id: 'a1', name: 'swarf', workspace: { kind: 'machine', nodeId: 'node-laptop', root: 'D:\\Git\\swarf' }, remotes: [{ name: 'origin', url: origin }] });
    store.chats.create({ id: 'c1', title: 'chat', profileId: 'p', appId: 'a1', workspace: { kind: 'machine', nodeId: 'node-laptop', root: 'D:\\Git\\swarf' } } as never);

    const state = await json<AppRepoState>(await send('GET', '/api/apps/a1/repo'));
    expect(state.folder).toMatchObject({ state: 'other-machine', path: 'D:\\Git\\swarf', folderName: 'swarf' });
    expect((await send('POST', '/api/apps/a1/repo/clone', {})).status).toBe(400);

    const parent = tmp('ob-apprepo-parent-');
    const res = await send('POST', '/api/apps/a1/repo/clone', { parentPath: parent });
    expect(res.status).toBe(200);
    expect(existsSync(join(parent, 'swarf', 'a.txt'))).toBe(true);

    const app = store.apps.get('a1')!;
    expect(app.workspace).toMatchObject({ kind: 'location', subpath: 'swarf' });
    const locationId = (app.workspace as { locationId: string }).locationId;
    expect(store.locations.paths(locationId).sort((a, b) => a.nodeId.localeCompare(b.nodeId))).toEqual([
      { locationId, nodeId: 'node-laptop', path: 'D:\\Git' },
      { locationId, nodeId: 'node-pc', path: parent },
    ]);
    // Its chat moved with it, so it resolves on both machines too.
    expect(store.chats.get('c1')?.workspace).toEqual(app.workspace);
    expect((await json<AppRepoState>(await send('GET', '/api/apps/a1/repo'))).folder).toMatchObject({ state: 'repo' });
  }, 60_000);

  it('init makes a folder with files a repo with the stored remotes, and is refused for one that already is', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'x.txt'), 'x');
    newApp('a1', dir, { remotes: [{ name: 'origin', url: 'https://git.example.com/me/x.git' }] });
    expect((await json<AppRepoState>(await send('GET', '/api/apps/a1/repo'))).folder).toEqual({ state: 'not-repo', root: dir });
    const made1 = await json<{ repo: AppRepoState }>(await send('POST', '/api/apps/a1/repo/init', {}));
    expect(made1.repo.folder).toMatchObject({ state: 'repo', differs: [] });
    expect((await send('POST', '/api/apps/a1/repo/init', {})).status).toBe(409);
  });
});

describe.skipIf(!hasGit)('the Git tab’s reads', () => {
  it('log, one commit, stats and remotes for an app’s folder', async () => {
    const dir = repo();
    newApp('a1', dir);
    const log = await json<{ commits: { sha: string; subject: string; unpushed: boolean }[]; more: boolean }>(await send('GET', '/api/apps/a1/git/log?limit=10'));
    expect(log.commits.map((c) => c.subject)).toEqual(['first']);
    expect(log.more).toBe(false);

    const shown = await json<{ commit: { subject: string }; diff: string }>(await send('GET', `/api/apps/a1/git/commits/${log.commits[0]!.sha}`));
    expect(shown.commit.subject).toBe('first');
    expect(shown.diff).toContain('+one');
    const bad = await send('GET', '/api/apps/a1/git/commits/--help');
    expect(bad.status).toBe(400);
    expect((await json(bad)).code).toBe('bad-commit');

    expect(await json(await send('GET', '/api/apps/a1/git/stats'))).toMatchObject({ commits30d: 1, branches: 1 });
    expect(await json<GitRemotesView>(await send('GET', '/api/apps/a1/git/remotes'))).toMatchObject({ branch: 'main', remotes: [] });
  });

  it('lists branches and deletes one the safe way', async () => {
    const dir = repo();
    g(dir, 'branch', 'old');
    newApp('a1', dir);
    const list = await json<{ base: string | null; branches: { name: string; merged: boolean | null }[] }>(await send('GET', '/api/apps/a1/git/branch-list'));
    expect(list.base).toBe('main');
    expect(list.branches.map((b) => b.name).sort()).toEqual(['main', 'old']);
    expect((await send('POST', '/api/apps/a1/git/branch-delete', { branch: 'old' })).status).toBe(204);
    const gone = await json<{ branches: { name: string }[] }>(await send('GET', '/api/apps/a1/git/branch-list'));
    expect(gone.branches.map((b) => b.name)).toEqual(['main']);
    const current = await send('POST', '/api/apps/a1/git/branch-delete', { branch: 'main' });
    expect(current.status).toBe(409);
    expect((await json(current)).error).toMatch(/the branch you are on/);
    const bad = await send('POST', '/api/apps/a1/git/branch-delete', { branch: '-D' });
    expect(bad.status).toBe(400);
    expect((await json(bad)).code).toBe('bad-branch');
    expect((await send('POST', '/api/apps/a1/git/branch-delete', {})).status).toBe(400);
  });

  it('answers not-on-this-machine for an app whose folder is elsewhere', async () => {
    store.apps.create({ id: 'a1', name: 'x', workspace: { kind: 'machine', nodeId: 'node-laptop', root: 'D:\\x' } });
    for (const path of ['/git/log', '/git/stats', '/git/remotes']) {
      const res = await send('GET', `/api/apps/a1${path}`);
      expect(res.status, path).toBe(409);
      expect((await json(res)).code, path).toBe('not-on-this-machine');
    }
  });

  it('push with a remote sends the current branch there, and refuses a name the folder lacks', async () => {
    const origin = bare();
    const dir = join(tmp(), 'app');
    execFileSync('git', ['clone', '-q', origin, dir]);
    identity(dir);
    writeFileSync(join(dir, 'b.txt'), 'two\n');
    g(dir, 'add', '-A');
    g(dir, 'commit', '-q', '-m', 'second');
    newApp('a1', dir);
    expect((await json<GitRemotesView>(await send('GET', '/api/apps/a1/git/remotes'))).remotes[0]).toMatchObject({ name: 'origin', ahead: 1 });
    expect((await send('POST', '/api/apps/a1/git/push', { remote: 'origin' })).status).toBe(200);
    expect((await json<GitRemotesView>(await send('GET', '/api/apps/a1/git/remotes'))).remotes[0]).toMatchObject({ name: 'origin', ahead: 0 });
    const bad = await send('POST', '/api/apps/a1/git/push', { remote: '--force' });
    expect(bad.status).toBe(400);
    expect((await json(bad)).code).toBe('bad-remote');
    expect((await send('POST', '/api/apps/a1/git/fetch', {})).status).toBe(200);
  }, 60_000);
});

describe('GitHub through the app', () => {
  beforeEach(() => {
    store.apps.create({ id: 'a1', name: 'x', githubRepo: 'o/r' });
    store.apps.create({ id: 'a2', name: 'y' });
  });

  it('an app with no GitHub repo answers no-github-repo and never runs gh', async () => {
    for (const path of ['/prs', '/prs/1', '/discussions', '/github-stats']) {
      const res = await send('GET', `/api/apps/a2${path}`);
      expect(res.status, path).toBe(409);
      expect((await json(res)).code, path).toBe('no-github-repo');
    }
    expect(ghCalls).toEqual([]);
  });

  it('GitHub turned off answers github-off', async () => {
    store.settings.update({ githubEnabled: false });
    const res = await send('GET', '/api/apps/a1/prs');
    expect(res.status).toBe(409);
    expect((await json(res)).code).toBe('github-off');
  });

  it('lists pull requests for the app’s repo', async () => {
    const res = await send('GET', '/api/apps/a1/prs?state=closed');
    expect(await json(res)).toEqual({ repo: 'o/r', pulls: [] });
    expect(ghCalls[0]!.args.slice(0, 6)).toEqual(['pr', 'list', '--repo', 'o/r', '--state', 'closed']);
    expect((await send('GET', '/api/apps/a1/prs?state=all')).status).toBe(400);
  });

  it('merge takes only a known method and a pull request number', async () => {
    expect((await send('POST', '/api/apps/a1/prs/3/merge', { method: 'admin' })).status).toBe(400);
    expect((await send('POST', '/api/apps/a1/prs/0/merge', { method: 'merge' })).status).toBe(400);
    expect((await send('POST', '/api/apps/a1/prs/x/merge', { method: 'merge' })).status).toBe(400);
    expect(ghCalls).toEqual([]);
    expect((await send('POST', '/api/apps/a1/prs/3/merge', { method: 'rebase' })).status).toBe(204);
    expect(ghCalls[0]!.args).toEqual(['pr', 'merge', '3', '--repo', 'o/r', '--rebase']);
  });

  it('a comment, a new issue and a new pull request send their text on stdin', async () => {
    expect((await send('POST', '/api/apps/a1/prs/3/comment', { body: '  ' })).status).toBe(400);
    expect((await send('POST', '/api/apps/a1/prs/3/comment', { body: 'looks good' })).status).toBe(204);
    expect(ghCalls[0]).toEqual({ args: ['pr', 'comment', '3', '--repo', 'o/r', '--body-file', '-'], input: 'looks good' });

    ghAnswer = 'https://github.com/o/r/issues/7\n';
    const issue = await send('POST', '/api/apps/a1/issues', { title: 'Broken', body: 'steps' });
    expect(issue.status).toBe(201);
    expect(await json(issue)).toEqual({ number: 7, url: 'https://github.com/o/r/issues/7' });
    expect((await send('POST', '/api/apps/a1/issues', { body: 'no title' })).status).toBe(400);

    ghAnswer = 'https://github.com/o/r/pull/8\n';
    const pr = await send('POST', '/api/apps/a1/prs', { title: 'Add it', head: 'feat/it', base: 'dev' });
    expect(pr.status).toBe(201);
    expect(ghCalls.at(-1)).toEqual({ args: ['pr', 'create', '--repo', 'o/r', '--head', 'feat/it', '--base', 'dev', '--title', 'Add it', '--body-file', '-'], input: '' });
    const bad = await send('POST', '/api/apps/a1/prs', { title: 'Add it', head: '--web', base: 'dev' });
    expect(bad.status).toBe(409);
    expect((await json(bad)).code).toBe('gh-failed');
  });

  it('lists workflow runs for a branch, opens one by its long id, and re-runs it', async () => {
    expect(await json(await send('GET', '/api/apps/a1/runs?branch=dev'))).toEqual({ repo: 'o/r', runs: [] });
    expect(ghCalls[0]!.args.slice(-2)).toEqual(['--branch', 'dev']);
    await send('GET', '/api/apps/a1/runs');
    expect(ghCalls[1]!.args).not.toContain('--branch');
    const bad = await send('GET', '/api/apps/a1/runs?branch=--web');
    expect(bad.status).toBe(409);
    expect((await json(bad)).code).toBe('gh-failed');

    expect((await send('POST', '/api/apps/a1/runs/47977113787/rerun', { failed: true })).status).toBe(204);
    expect(ghCalls.at(-1)!.args).toEqual(['run', 'rerun', '47977113787', '--repo', 'o/r', '--failed']);
    expect((await send('POST', '/api/apps/a1/runs/47977113787/rerun', { failed: 'yes' })).status).toBe(400);
    expect((await send('POST', '/api/apps/a1/runs/x/rerun', {})).status).toBe(400);
    expect((await send('GET', '/api/apps/a2/runs')).status).toBe(409);
  });

  it('lists releases and opens one by its tag, which may hold a slash', async () => {
    expect(await json(await send('GET', '/api/apps/a1/releases'))).toEqual({ repo: 'o/r', releases: [] });
    ghAnswer = JSON.stringify({ tagName: 'release/v1', name: 'One', body: 'Notes', url: 'https://github.com/o/r/releases/tag/release/v1', assets: [] });
    const one = await json(await send('GET', `/api/apps/a1/release?tag=${encodeURIComponent('release/v1')}`));
    // No folder on this machine, so the commits since it can't be counted.
    expect(one).toMatchObject({ tag: 'release/v1', body: 'Notes', commitsSince: null });
    expect(ghCalls.at(-1)!.args.slice(0, 3)).toEqual(['release', 'view', 'release/v1']);
    expect((await send('GET', '/api/apps/a1/release')).status).toBe(400);
    const bad = await send('GET', `/api/apps/a1/release?tag=${encodeURIComponent('--web')}`);
    expect(bad.status).toBe(409);
    expect((await json(bad)).code).toBe('gh-failed');
    expect((await send('GET', '/api/apps/a2/releases')).status).toBe(409);
  });

  it('a discussion reply needs text and a discussion number', async () => {
    expect((await send('POST', '/api/apps/a1/discussions/4/reply', { body: '  ' })).status).toBe(400);
    expect((await send('POST', '/api/apps/a1/discussions/x/reply', { body: 'hi' })).status).toBe(400);
    expect(ghCalls).toEqual([]);
    ghAnswer = JSON.stringify({ data: { repository: { discussion: { id: 'D_1' } }, addDiscussionComment: { comment: { id: 'DC_1' } } } });
    expect((await send('POST', '/api/apps/a1/discussions/4/reply', { body: 'hi there' })).status).toBe(204);
    expect(JSON.parse(ghCalls.at(-1)!.input ?? '{}')).toMatchObject({ variables: { id: 'D_1', body: 'hi there' } });
  });

  it('github-stats works with no folder here, leaving the commits since the release unknown', async () => {
    ghAnswer = JSON.stringify({ data: { repository: { issues: { totalCount: 2 }, pullRequests: { totalCount: 1 }, latestRelease: { tagName: 'v1', publishedAt: '2026-01-01T00:00:00Z' }, ref: null } } });
    expect(await json(await send('GET', '/api/apps/a1/github-stats'))).toMatchObject({ openIssues: 2, openPulls: 1, checks: 'none', latestRelease: { tag: 'v1' }, commitsSinceRelease: null });
  });
});
