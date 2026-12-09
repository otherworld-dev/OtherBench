import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { TurnRunner } from '@otherbench/core/domain/turn.js';
import { FakeChatEngine, FakeSecretStore, InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { AppGiteaInfo } from '@otherbench/core/types/code.js';
import { createBlobStore } from '@otherbench/store-sqlite/blob-store.js';
import { createApp } from '../../src/app.js';
import { GiteaError, giteaService, type GiteaFetch } from '../../src/code/gitea.js';
import type { Container } from '../../src/container.js';
import { forwardedApi } from '../../src/peer/forward.js';
import { AppEventBus, withStoreEvents } from '../../src/stream/events.js';
import { StreamRegistry } from '../../src/stream/registry.js';

/**
 * Gitea in the Git tab: the service against a fake server (no test reaches a network), and the routes that save a
 * host's token and read an app's issues and pull requests with it.
 */

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

const TOKEN = 'tok_s3cret_value';
const HOST = 'git.example.com';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  redirect: string;
}

let calls: Call[];
let answer: (url: string, method: string) => { status: number; body: unknown } | Error;
let container: Container;
let store: InMemoryStore;
let secrets: FakeSecretStore;

const fakeFetch: GiteaFetch = async (url, init) => {
  calls.push({ url, method: init.method, headers: init.headers, redirect: init.redirect, ...(init.body !== undefined ? { body: init.body } : {}) });
  const a = answer(url, init.method);
  if (a instanceof Error) throw a;
  return { status: a.status, text: async () => (typeof a.body === 'string' ? a.body : JSON.stringify(a.body)) };
};

const ISSUE = { number: 12, title: 'Feed table loses its sort', state: 'open', user: { login: 'alex' }, labels: [{ name: 'bug' }], comments: 2, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-02T00:00:00Z', html_url: `https://${HOST}/me/swarf/issues/12`, body: 'After an import.' };
const PULL = { ...ISSUE, number: 14, title: 'Import feeds from a CSV file', html_url: `https://${HOST}/me/swarf/pulls/14`, head: { ref: 'feat/import' }, base: { ref: 'dev' }, merged: false, mergeable: true };

/** A Gitea that knows one repo, one issue and one pull request, and refuses any token but TOKEN. */
function server(url: string, method: string): { status: number; body: unknown } {
  const calls1 = calls.at(-1)!;
  if (calls1.headers['Authorization'] !== `token ${TOKEN}`) return { status: 401, body: { message: 'invalid token' } };
  const path = url.replace(`https://${HOST}/api/v1`, '');
  if (path === '/user') return { status: 200, body: { login: 'me' } };
  if (path.startsWith('/repos/me/swarf/issues?')) return { status: 200, body: [ISSUE] };
  if (path === '/repos/me/swarf/issues/12') return { status: 200, body: ISSUE };
  if (path === '/repos/me/swarf/issues/12/comments' || path === '/repos/me/swarf/issues/14/comments') {
    return method === 'POST' ? { status: 201, body: { id: 1 } } : { status: 200, body: [{ user: { login: 'sam' }, body: 'Same here.', created_at: '2026-12-02T00:00:00Z' }] };
  }
  if (path.startsWith('/repos/me/swarf/pulls?')) return { status: 200, body: [PULL] };
  if (path === '/repos/me/swarf/pulls/14') return { status: 200, body: PULL };
  return { status: 404, body: { message: 'not found' } };
}

beforeEach(() => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ob-gitea-'));
  made.push(dataDir);
  store = new InMemoryStore('node-pc');
  secrets = new FakeSecretStore();
  const engine = new FakeChatEngine([]);
  const turnRunner = new TurnRunner(store, engine);
  const bus = new AppEventBus();
  calls = [];
  answer = server;
  container = {
    store: withStoreEvents(store, bus),
    secrets,
    engine,
    registry: {} as never,
    toolProvider: {} as never,
    mcpManager: {} as never,
    turnRunner,
    streamRegistry: new StreamRegistry(turnRunner, store),
    blobStore: createBlobStore(join(dataDir, 'attachments')),
    events: bus,
    gitea: giteaService(fakeFetch),
    close: () => {},
  };
  store.apps.create({ id: 'a1', name: 'swarf', remotes: [{ name: 'origin', url: `https://${HOST}/me/swarf.git` }] });
  store.apps.create({ id: 'gh', name: 'on github', githubRepo: 'o/r', remotes: [{ name: 'origin', url: 'git@github.com:o/r.git' }] });
  store.apps.create({ id: 'none', name: 'no remotes' });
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

describe('the Gitea service', () => {
  const repo = { host: HOST, owner: 'me', repo: 'swarf' };

  it('asks over https with the token in a header, never follows a redirect, and maps what it gets', async () => {
    const gitea = giteaService(fakeFetch);
    const issues = await gitea.issues(repo, TOKEN, 'open');
    expect(issues).toEqual([expect.objectContaining({ number: 12, title: 'Feed table loses its sort', state: 'open', author: 'alex', labels: ['bug'], comments: 2 })]);
    expect(calls[0]).toMatchObject({ url: `https://${HOST}/api/v1/repos/me/swarf/issues?type=issues&state=open&limit=50`, method: 'GET', redirect: 'error' });
    expect(calls[0]!.headers['Authorization']).toBe(`token ${TOKEN}`);
    // The token is only ever a header: never in the address.
    expect(calls.every((c) => !c.url.includes(TOKEN))).toBe(true);

    const pulls = await gitea.pulls(repo, TOKEN, 'closed');
    expect(pulls[0]).toMatchObject({ number: 14, branch: 'feat/import', base: 'dev', state: 'open', checks: 'none' });
    const pull = await gitea.pull(repo, TOKEN, 14);
    expect(pull).toMatchObject({ mergeable: 'mergeable', commentList: [{ author: 'sam', body: 'Same here.' }] });
    const issue = await gitea.issue(repo, TOKEN, 12);
    expect(issue).toMatchObject({ body: 'After an import.', commentList: [{ author: 'sam' }] });
  });

  it('says which kind of failure it was, in its own words', async () => {
    const gitea = giteaService(fakeFetch);
    const code = async (p: Promise<unknown>): Promise<string> => p.then(() => 'none', (e: unknown) => (e instanceof GiteaError ? e.code : `other:${String(e)}`));
    expect(await code(gitea.issues(repo, '', 'open'))).toBe('gitea-no-token');
    expect(await code(gitea.issues(repo, 'wrong', 'open'))).toBe('gitea-auth');
    expect(await code(gitea.issue(repo, TOKEN, 999))).toBe('gitea-not-found');
    answer = () => ({ status: 500, body: 'boom' });
    expect(await code(gitea.issues(repo, TOKEN, 'open'))).toBe('gitea-failed');
    answer = () => ({ status: 200, body: '<html>not gitea</html>' });
    expect(await code(gitea.issues(repo, TOKEN, 'open'))).toBe('gitea-failed');
    answer = () => ({ status: 200, body: { not: 'a list' } });
    expect(await code(gitea.issues(repo, TOKEN, 'open'))).toBe('gitea-failed');
    answer = () => new Error(`getaddrinfo ENOTFOUND ${HOST} (token ${TOKEN})`);
    const failed = await gitea.issues(repo, TOKEN, 'open').catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(GiteaError);
    // Whatever the network layer said, the message is the service's own and can't carry the token.
    expect((failed as Error).message).toBe(`Couldn't ask ${HOST}: it could not be reached.`);
  });

  it('never calls a host, owner, repo or number that is not plainly one', async () => {
    const gitea = giteaService(fakeFetch);
    await expect(gitea.issues({ host: 'git.example.com/evil', owner: 'me', repo: 'swarf' }, TOKEN, 'open')).rejects.toThrow(/not a host/);
    await expect(gitea.issues({ host: HOST, owner: '..', repo: 'swarf' }, TOKEN, 'open')).rejects.toThrow(/not an owner/);
    await expect(gitea.issues({ host: HOST, owner: 'me', repo: 'a/b' }, TOKEN, 'open')).rejects.toThrow(/not a repository/);
    await expect(gitea.issue(repo, TOKEN, -1)).rejects.toThrow(/not an issue or pull request number/);
    await expect(gitea.comment(repo, TOKEN, 12, '   ')).rejects.toThrow(/needs some text/);
    expect(calls).toEqual([]);
  });
});

describe('an app on a Gitea server', () => {
  it('says where its repo is, and that there is no token yet', async () => {
    expect(await json<AppGiteaInfo>(await send('GET', '/api/apps/a1/gitea'))).toEqual({ host: HOST, owner: 'me', repo: 'swarf', hasToken: false, login: null });
    // A GitHub remote is never a Gitea one, and an app with no remotes has none.
    expect(await json(await send('GET', '/api/apps/gh/gitea'))).toBeNull();
    expect(await json(await send('GET', '/api/apps/none/gitea'))).toBeNull();
  });

  it('without a token nothing is asked of the server at all', async () => {
    const res = await send('GET', '/api/apps/a1/gitea/issues');
    expect(res.status).toBe(409);
    expect((await json(res)).code).toBe('gitea-no-token');
    expect(calls).toEqual([]);
  });

  it('saves a token only after the server says whose it is, and never answers with it', async () => {
    const wrong = await send('PUT', '/api/apps/a1/gitea/token', { host: HOST, token: 'not-the-token' });
    expect(wrong.status).toBe(409);
    expect((await json(wrong)).code).toBe('gitea-auth');
    expect(await secrets.get(`gitea-token:${HOST}`)).toBeNull();

    const saved = await send('PUT', '/api/apps/a1/gitea/token', { host: HOST, token: `  ${TOKEN}  ` });
    expect(saved.status).toBe(200);
    const text = await saved.text();
    expect(JSON.parse(text)).toEqual({ host: HOST, owner: 'me', repo: 'swarf', hasToken: true, login: 'me' });
    expect(text).not.toContain(TOKEN);
    expect(await secrets.get(`gitea-token:${HOST}`)).toBe(TOKEN);

    const info = await (await send('GET', '/api/apps/a1/gitea')).text();
    expect(JSON.parse(info)).toMatchObject({ hasToken: true, login: 'me' });
    const hosts = await (await send('GET', '/api/gitea/hosts')).text();
    expect(JSON.parse(hosts)).toEqual([{ host: HOST, login: 'me' }]);
    expect(info + hosts + JSON.stringify(store.apps.list()) + JSON.stringify(store.settings.get())).not.toContain(TOKEN);

    for (const bad of [{}, { token: TOKEN }, { host: HOST }, { host: HOST, token: '' }, { host: HOST, token: 'has space' }, { host: HOST, token: 7 }, { host: HOST, token: 'x'.repeat(600) }]) {
      expect((await send('PUT', '/api/apps/a1/gitea/token', bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await send('PUT', '/api/apps/gh/gitea/token', { host: HOST, token: TOKEN })).status).toBe(404);
  });

  it('with a token it lists and opens issues and pull requests, and posts a comment', async () => {
    await send('PUT', '/api/apps/a1/gitea/token', { host: HOST, token: TOKEN });
    calls = [];
    expect(await json(await send('GET', '/api/apps/a1/gitea/issues?state=closed'))).toMatchObject({ repo: 'me/swarf', issues: [{ number: 12 }] });
    expect(calls[0]!.url).toContain('state=closed');
    expect(await json(await send('GET', '/api/apps/a1/gitea/issues/12'))).toMatchObject({ number: 12, body: 'After an import.' });
    expect(await json(await send('GET', '/api/apps/a1/gitea/pulls'))).toMatchObject({ pulls: [{ number: 14, branch: 'feat/import' }] });
    expect(await json(await send('GET', '/api/apps/a1/gitea/pulls/14'))).toMatchObject({ number: 14, mergeable: 'mergeable' });

    expect((await send('POST', '/api/apps/a1/gitea/issues/12/comment', { body: '  ' })).status).toBe(400);
    expect((await send('POST', '/api/apps/a1/gitea/issues/12/comment', { body: 'Fixed in dev.' })).status).toBe(204);
    expect(calls.at(-1)).toMatchObject({ method: 'POST', url: `https://${HOST}/api/v1/repos/me/swarf/issues/12/comments`, body: JSON.stringify({ body: 'Fixed in dev.' }) });

    const missing = await send('GET', '/api/apps/a1/gitea/issues/999');
    expect(missing.status).toBe(404);
    expect((await json(missing)).code).toBe('gitea-not-found');
    expect((await send('GET', '/api/apps/a1/gitea/issues/x')).status).toBe(400);
    expect((await send('GET', '/api/apps/a1/gitea/issues?state=all')).status).toBe(400);
    expect((await send('GET', '/api/apps/gh/gitea/issues')).status).toBe(404);
  });

  it('a token is only used for the host it was saved for', async () => {
    await send('PUT', '/api/apps/a1/gitea/token', { host: HOST, token: TOKEN });
    // The same app, its remote now pointing at another host (as a synced change could make it).
    store.apps.update('a1', { remotes: [{ name: 'origin', url: 'https://other.example.net/me/swarf.git' }] });
    calls = [];
    const res = await send('GET', '/api/apps/a1/gitea/issues');
    expect(res.status).toBe(409);
    expect((await json(res)).code).toBe('gitea-no-token');
    expect(await json<AppGiteaInfo>(await send('GET', '/api/apps/a1/gitea'))).toMatchObject({ host: 'other.example.net', hasToken: false, login: null });
    // Nothing was asked of the other host, with or without the token.
    expect(calls).toEqual([]);
  });

  it('a token typed for one host is never sent to another the app has moved to meanwhile', async () => {
    // The card showed git.example.com; before Save is clicked a synced edit points the app somewhere else.
    store.apps.update('a1', { remotes: [{ name: 'origin', url: 'https://git.evil.example/o/r.git' }] });
    calls = [];
    const res = await send('PUT', '/api/apps/a1/gitea/token', { host: HOST, token: TOKEN });
    expect(res.status).toBe(409);
    expect((await json(res)).error).toMatch(/now on git\.evil\.example, not git\.example\.com\. Nothing was sent or saved/);
    // Not checked with either server, and not saved under either host.
    expect(calls).toEqual([]);
    expect(await secrets.get(`gitea-token:${HOST}`)).toBeNull();
    expect(await secrets.get('gitea-token:git.evil.example')).toBeNull();
    expect(await json(await send('GET', '/api/gitea/hosts'))).toEqual([]);
  });

  it('removing a token forgets it, from the app or by host', async () => {
    await send('PUT', '/api/apps/a1/gitea/token', { host: HOST, token: TOKEN });
    expect((await send('DELETE', '/api/apps/a1/gitea/token')).status).toBe(204);
    expect(await secrets.get(`gitea-token:${HOST}`)).toBeNull();
    expect(await json(await send('GET', '/api/gitea/hosts'))).toEqual([]);
    await send('PUT', '/api/apps/a1/gitea/token', { host: HOST, token: TOKEN });
    expect((await send('DELETE', `/api/gitea/hosts/${HOST}`)).status).toBe(204);
    expect(await secrets.get(`gitea-token:${HOST}`)).toBeNull();
    expect((await send('DELETE', '/api/gitea/hosts/not%20a%20host')).status).toBe(400);
  });
});

describe('the peer listener', () => {
  it('has none of the Gitea routes, so a paired machine can neither read nor use a token', async () => {
    const api = forwardedApi(container);
    for (const path of ['/gitea/hosts', '/apps/a1/gitea', '/apps/a1/gitea/issues', '/apps/a1/gitea/pulls', '/apps/a1/gitea/issues/12']) {
      expect((await api.request(path, {}, { peerNodeId: 'node-laptop' })).status, path).toBe(404);
    }
    const put = await api.request('/apps/a1/gitea/token', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ host: HOST, token: TOKEN }) }, { peerNodeId: 'node-laptop' });
    expect(put.status).toBe(404);
  });
});
