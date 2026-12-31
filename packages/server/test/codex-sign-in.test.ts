import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeSecretStore, InMemoryStore } from '@otherbench/core/testing/fakes.js';
import type { Connection } from '@otherbench/core/types/config.js';
import type { PlanUsage } from '@otherbench/core/types/usage.js';
import { createApp } from '../src/app.js';
import { createContainer, type Container } from '../src/container.js';
import { OPENAI, OpenAiAuth } from '../src/codex/openai-auth.js';
import { CodexSignIn } from '../src/codex/sign-in.js';
import { CodexTokens, codexPlanRef, type PlanRecord } from '../src/codex/tokens.js';
import { Syncer } from '../src/peer/syncer.js';
import { fakeOpenAi, type FakeOpenAi } from './fixtures/fake-openai.js';

const DESKTOP = 'http://tauri.localhost';

let dir: string;
let openai: FakeOpenAi;
let container: Container;
let tokens: CodexTokens;
let signIn: CodexSignIn;
let logged: string[];

function connection(id: string, over: Partial<Connection> = {}): void {
  container.store.connections.create({ id, name: id, kind: 'codex', baseUrl: null, secretRef: null, extraHeaders: {}, status: 'unknown', statusMessage: null, checkedAt: null, ...over });
}
const kept = async (id = 'c1'): Promise<PlanRecord | null> => JSON.parse((await container.secrets.get(codexPlanRef(id))) ?? 'null') as PlanRecord | null;

beforeEach(async () => {
  logged = [];
  for (const how of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, how).mockImplementation((...said: unknown[]) => void logged.push(said.map((s) => (s instanceof Error ? `${s.message} ${s.stack}` : JSON.stringify(s))).join(' ')));
  openai = await fakeOpenAi();
  use({ store: new InMemoryStore(), secrets: new FakeSecretStore() } as unknown as Container);
});
afterEach(async () => {
  signIn.dispose();
  await openai.close();
  vi.restoreAllMocks();
});

function use(made: Container): void {
  container = made;
  // Never the real OpenAI.
  const auth = new OpenAiAuth(openai.endpoints);
  tokens = new CodexTokens({ secrets: container.secrets, settings: container.store.settings, connection: (id) => container.store.connections.get(id), auth });
  signIn = new CodexSignIn({ tokens, settings: container.store.settings, auth });
  container.codexTokens = tokens;
  container.codexSignIn = signIn;
  connection('c1');
}
/** For what needs the real database, SecretStore and wiring. */
function withRealContainer(): void {
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'otherbench-codex-sign-in-'));
    use(await createContainer({ dbPath: join(dir, 'otherbench.db'), secretsPath: join(dir, 'secrets.json'), secretsPassphrase: 'test' }));
  });
  afterEach(async () => {
    signIn.dispose();
    container.close();
    await container.settled?.();
    rmSync(dir, { recursive: true, force: true });
  });
}

/** As a browser: no redirect followed, any Host. */
function visit(url: string, host?: string, method = 'GET'): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((done, fail) => {
    request(url, { method, headers: host === undefined ? {} : { host } }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += String(chunk)));
      res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, body }));
    })
      .on('error', fail)
      .end();
  });
}
/** Signs in all the way. */
async function through(id = 'c1', over: Record<string, string | null> = {}): Promise<string> {
  const { url } = await signIn.start(id);
  return (await visit(openai.agree(url, over))).body;
}
/** Holds OpenAI's answer to the exchange back until `go`. */
function heldExchange(): { asked: Promise<void>; go: () => void } {
  let go!: () => void;
  let asked!: () => void;
  const gate = new Promise<void>((done) => (go = done));
  const seen = new Promise<void>((done) => (asked = done));
  openai.onToken = async () => {
    asked();
    await gate;
    return false;
  };
  return { asked: seen, go };
}

it('uses exactly these addresses', () => {
  expect(OPENAI).toEqual({
    issuer: 'https://auth.openai.com',
    authorize: 'https://auth.openai.com/api/accounts/authorize',
    token: 'https://auth.openai.com/api/accounts/oauth/token',
    jwks: 'https://auth.openai.com/.well-known/jwks.json',
    configuration: 'https://auth.openai.com/.well-known/openid-configuration',
  });
});

describe('signing in', () => {
  it('asks for the plan, and keeps what comes back', async () => {
    const { url } = await signIn.start('c1');
    const asked = Object.fromEntries(new URL(url).searchParams);
    expect(asked).toEqual({
      client_id: 'dynamic_agent_client',
      agent_name_hint: 'OtherBench',
      ext_agent_host_id: expect.stringMatching(/^urn:uuid:[0-9a-f-]{36}$/),
      response_type: 'code',
      redirect_uri: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/),
      scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
      resource: 'https://api.openai.com/v1',
      state: expect.stringMatching(/^[\w-]{43}$/),
      nonce: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge_method: 'S256',
      code_challenge: expect.stringMatching(/^[\w-]{43}$/),
    });
    expect(signIn.progress('c1')).toEqual({ waiting: true, problem: null });
    const page = await visit(openai.agree(url));
    expect(page.body).toBe('Signed in. You can close this tab and go back to OtherBench.');
    expect(page.headers).toMatchObject({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'content-type': 'text/plain; charset=utf-8' });
    expect(openai.headers[0]!['content-type']).toMatch(/^application\/x-www-form-urlencoded/);
    expect(openai.exchanges[0]).not.toHaveProperty('client_secret');
    expect(signIn.progress('c1')).toEqual({ waiting: false, problem: null });
    expect(await tokens.state('c1')).toEqual({ via: 'plan', email: 'someone@example.com' });
    expect((await tokens.current('c1')).token).toMatch(/^access-/);
    // Answered once: nothing listens any more.
    await expect(visit(asked['redirect_uri']!)).rejects.toThrow();
  });

  it('names this machine the same way each time', async () => {
    connection('c2');
    const host = async (id: string) => new URL((await signIn.start(id)).url).searchParams.get('ext_agent_host_id');
    expect(await host('c1')).toBe(await host('c2'));
  });

  it('signs in again as the same client, with nothing about the user in the address', async () => {
    await through();
    const first = (await kept())!;
    const { url } = await signIn.start('c1');
    expect(url.startsWith(`${openai.endpoints.authorize}?`)).toBe(true);
    const asked = new URL(url).searchParams;
    expect(asked.get('client_id')).toBe(first.clientId);
    for (const name of ['agent_name_hint', 'login_hint', 'id_token_hint']) expect(asked.has(name)).toBe(false);
    expect((await visit(openai.agree(url))).body).toMatch(/^Signed in/);
    const second = (await kept())!;
    expect(second.clientId).toBe(first.clientId);
    expect(second.tokens!.refresh).not.toBe(first.tokens!.refresh);
    expect(Object.keys(second).sort()).toEqual(['clientId', 'email', 'tokens']);
  });

  it('starts afresh when OpenAI no longer takes the client id', async () => {
    await tokens.keep('c1', { clientId: null, email: null, tokens: null });
    const { url } = await signIn.start('c1');
    expect(new URL(url).searchParams.get('client_id')).toBe('dynamic_agent_client');
    expect((await visit(openai.agree(url))).body).toMatch(/^Signed in/);
  });

  it('a callback naming another client id is refused', async () => {
    await through();
    const before = await kept();
    expect(await through('c1', { client_id: 'someone-else' })).toBe('Sign-in did not work. Go back to OtherBench.');
    expect(openai.exchanges).toHaveLength(1);
    expect(await kept()).toEqual(before);
    expect(signIn.progress('c1').problem).toMatch(/different/);
  });

  it('a first callback without a client id is refused', async () => {
    expect(await through('c1', { client_id: null })).toMatch(/did not work/);
    expect(await kept()).toBeNull();
  });

  it('a wrong state or nonce is refused', async () => {
    const { url } = await signIn.start('c1');
    const good = openai.agree(url);
    for (const over of [{ state: 'wrong' }, { state: null }]) {
      expect((await visit(openai.agree(url, over))).body).toBe('This sign-in is not valid any more. Go back to OtherBench.');
    }
    expect(openai.exchanges).toHaveLength(0);
    // A stray visit doesn't end the sign-in the user is in the middle of.
    expect(signIn.progress('c1').waiting).toBe(true);
    openai.claims = { nonce: 'wrong' };
    expect((await visit(good)).body).toMatch(/did not work/);
    expect(await kept()).toBeNull();
  });

  it('access_denied saves nothing', async () => {
    expect(await through('c1', { code: null, error: 'access_denied', error_description: '<b>hello</b>' })).toBe('Sign-in did not work. Go back to OtherBench.');
    expect(openai.exchanges).toHaveLength(0);
    expect(await kept()).toBeNull();
    expect(signIn.progress('c1')).toEqual({ waiting: false, problem: expect.stringMatching(/wasn't allowed/) });
  });

  it('a grant without chatgpt.tokens.use.direct says plan use was not allowed', async () => {
    openai.grant = { scope: 'openid profile email offline_access resource.invoke' };
    await through();
    expect(await kept()).toBeNull();
    expect(signIn.progress('c1').problem).toMatch(/plan/);
    await vi.waitFor(() => expect(openai.revoked).toHaveLength(1));
  });

  it.each<[string, () => void]>([
    ['signature', () => (openai.signingKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey)],
    ['algorithm none', () => (openai.header = { alg: 'none' })],
    ['algorithm HS256', () => (openai.header = { alg: 'HS256' })],
    ['key', () => (openai.header = { kid: 'k2' })],
    ['issuer', () => (openai.claims = { iss: 'https://auth.openai.com.example' })],
    ['issuer with a slash', () => (openai.claims = { iss: `${openai.endpoints.issuer}/` })],
    ['audience', () => (openai.claims = { aud: 'dynamic_agent_client' })],
    ['expiry', () => (openai.claims = { exp: Math.floor(Date.now() / 1000) - 120 })],
    ['missing expiry', () => (openai.claims = { exp: undefined })],
    ['missing token', () => (openai.grant = { id_token: undefined })],
    ['shape', () => (openai.grant = { id_token: 'x.y' })],
  ])("the ID token's signature, issuer, audience and expiry are checked: %s", async (_what, spoil) => {
    spoil();
    expect(await through()).toMatch(/did not work/);
    expect(await kept()).toBeNull();
    expect(signIn.progress('c1').problem).not.toBeNull();
  });

  it('answers only its own address, and only by GET', async () => {
    const { url } = await signIn.start('c1');
    const good = openai.agree(url);
    const port = new URL(good).port;
    for (const host of [`localhost:${port}`, 'evil.example', '127.0.0.1']) expect((await visit(good, host)).status).toBe(403);
    expect((await visit(good, undefined, 'POST')).status).toBe(404);
    expect((await visit(`http://127.0.0.1:${port}/other`)).status).toBe(404);
    expect(openai.exchanges).toHaveLength(0);
    expect((await visit(good)).body).toMatch(/^Signed in/);
  });

  it('gives up after ten minutes', async () => {
    signIn = new CodexSignIn({ tokens, settings: container.store.settings, auth: new OpenAiAuth(openai.endpoints), waitMs: 30 });
    const { url } = await signIn.start('c1');
    await vi.waitFor(() => expect(signIn.progress('c1')).toEqual({ waiting: false, problem: expect.stringMatching(/10 minutes/) }));
    await expect(visit(openai.agree(url))).rejects.toThrow();
  });

  it('is only for a Codex connection', async () => {
    connection('other', { kind: 'openai' });
    await expect(signIn.start('other')).rejects.toThrow(/Codex/);
    await expect(signIn.start('missing')).rejects.toThrow(/Codex/);
  });
});

describe('a sign-in overtaken', () => {
  it('by a newer one: the older callback does nothing', async () => {
    const older = await signIn.start('c1');
    const newer = await signIn.start('c1');
    await expect(visit(openai.agree(older.url))).rejects.toThrow();
    expect(openai.exchanges).toHaveLength(0);
    expect((await visit(openai.agree(newer.url))).body).toMatch(/^Signed in/);
  });

  it('by a newer one while OpenAI answers the older', async () => {
    const wait = heldExchange();
    const older = await signIn.start('c1');
    const page = visit(openai.agree(older.url));
    await wait.asked;
    const newer = await signIn.start('c1');
    wait.go();
    expect((await page).body).toMatch(/not valid any more/);
    expect(await kept()).toBeNull();
    expect(signIn.progress('c1').waiting).toBe(true);
    expect((await visit(openai.agree(newer.url))).body).toMatch(/^Signed in/);
  });

  it('by one started in the same moment', async () => {
    const both = await Promise.allSettled([signIn.start('c1'), signIn.start('c1')]);
    expect(both.map((r) => r.status)).toEqual(['rejected', 'fulfilled']);
  });

  it.each<[string, () => unknown]>([
    ['cancel', () => signIn.cancel('c1')],
    ['sign-out', () => signIn.signOut('c1')],
    ['the connection being deleted', () => container.store.connections.delete('c1')],
    ['OtherBench closing', () => signIn.dispose()],
  ])('by %s: it saves nothing, and what OpenAI gave is taken back', async (what, act) => {
    const wait = heldExchange();
    const { url } = await signIn.start('c1');
    const page = visit(openai.agree(url)).catch(() => null);
    await wait.asked;
    await act();
    wait.go();
    await page;
    if (what !== 'OtherBench closing') await vi.waitFor(() => expect(openai.revoked).toHaveLength(1));
    expect(await kept()).toBeNull();
  });

  it.each<[string, () => unknown, number]>([
    ['sign-out', () => signIn.signOut('c1'), 2],
    ['the connection being deleted', () => (container.store.connections.delete('c1'), signIn.connectionGone('c1')), 2],
    ['the connection being deleted elsewhere', () => container.store.connections.delete('c1'), 1],
    ['cancel, which leaves the sign-in it had', () => signIn.cancel('c1'), 0],
  ])('while signing in again, by %s', async (_what, act, revoked) => {
    await through();
    const had = await kept();
    const wait = heldExchange();
    const { url } = await signIn.start('c1');
    const page = visit(openai.agree(url));
    await wait.asked;
    await act();
    wait.go();
    expect((await page).body).toMatch(/not valid any more/);
    await vi.waitFor(() => expect(openai.revoked).toHaveLength(revoked));
    await new Promise((done) => setTimeout(done, 30));
    expect(openai.revoked).toHaveLength(revoked);
    expect(await kept()).toEqual(revoked === 2 ? null : had);
  });

  it('by cancel while signing in again from an expired one: what OpenAI gave is taken back', async () => {
    await tokens.keep('c1', { clientId: 'issued', email: null, tokens: null });
    const wait = heldExchange();
    const page = visit(openai.agree((await signIn.start('c1')).url));
    await wait.asked;
    signIn.cancel('c1');
    wait.go();
    await page;
    await vi.waitFor(() => expect(openai.revoked).toHaveLength(1));
    expect(await tokens.state('c1')).toEqual({ via: 'expired' });
  });

  it('cancel stops listening and is no failure', async () => {
    const { url } = await signIn.start('c1');
    signIn.cancel('c1');
    await expect(visit(openai.agree(url))).rejects.toThrow();
    expect(signIn.progress('c1')).toEqual({ waiting: false, problem: null });
  });
});

describe('signing out', () => {
  it('revokes the refresh token', async () => {
    await through();
    const { clientId, tokens: had } = (await kept())!;
    expect(await signIn.signOut('c1')).toEqual({ revoked: true });
    expect(openai.revoked).toEqual([{ token: had!.refresh, token_type_hint: 'refresh_token', client_id: clientId }]);
    expect(await kept()).toBeNull();
    expect(await tokens.state('c1')).toEqual({ via: 'none' });
  });

  it('clears even if revoking fails', async () => {
    await through();
    openai.revokeStatus = 503;
    expect(await signIn.signOut('c1')).toEqual({ revoked: false });
    expect(await kept()).toBeNull();
  });

  it('revokes even when the sign-in could not be removed here, says so, and a retry does both', async () => {
    await through();
    const { refresh } = (await kept())!.tokens!;
    const remove = container.secrets.delete.bind(container.secrets);
    container.secrets.delete = () => Promise.reject(new Error('disk full'));
    await expect(signIn.signOut('c1')).rejects.toThrow(/couldn't be removed from this computer/);
    expect(openai.revoked.map((r) => r['token'])).toEqual([refresh]);
    expect(signIn.progress('c1').problem).toMatch(/couldn't be removed from this computer/);
    expect(await tokens.state('c1')).toEqual({ via: 'none' });
    openai.revokeStatus = 503;
    container.secrets.delete = remove;
    // Asked of OpenAI again, not taken for granted.
    expect(await signIn.signOut('c1')).toEqual({ revoked: false });
    expect(openai.revoked).toHaveLength(2);
    expect(await kept()).toBeNull();
    expect(signIn.progress('c1').problem).toBeNull();
  });

  it('does not claim a sign-in it could not read was ended, and a retry reads it again', async () => {
    await through();
    const { refresh } = (await kept())!.tokens!;
    const { secrets } = container;
    const get = secrets.get.bind(secrets);
    const remove = secrets.delete.bind(secrets);
    const fresh = () => {
      // As after a restart: nothing is in memory.
      const auth = new OpenAiAuth(openai.endpoints);
      tokens = new CodexTokens({ secrets, settings: container.store.settings, connection: (id) => container.store.connections.get(id), auth });
      signIn = new CodexSignIn({ tokens, settings: container.store.settings, auth });
    };
    fresh();
    secrets.get = () => Promise.reject(new Error('locked'));
    secrets.delete = () => Promise.reject(new Error('locked'));
    await expect(signIn.signOut('c1')).rejects.toThrow(/didn't confirm/);
    secrets.get = get;
    // Signed out as far as anyone asking for a token can tell.
    await expect(tokens.current('c1')).rejects.toThrow(/not signed in/);
    secrets.delete = remove;
    expect(await signIn.signOut('c1')).toEqual({ revoked: true });
    expect(openai.revoked.map((r) => r['token'])).toEqual([refresh]);
    expect(await kept()).toBeNull();

    await through();
    fresh();
    secrets.get = () => Promise.reject(new Error('locked'));
    expect(await signIn.signOut('c1')).toEqual({ revoked: false });
    secrets.get = get;
    expect(await kept()).toBeNull();
  });

  it('says nothing over a sign-in that finished while the old one could not be removed', async () => {
    await through();
    let fail!: () => void;
    container.secrets.delete = () => new Promise<void>((_done, no) => (fail = () => no(new Error('disk full'))));
    const out = signIn.signOut('c1');
    await vi.waitFor(() => expect(fail).toBeTypeOf('function'));
    expect(await through()).toMatch(/^Signed in/);
    fail();
    expect(await out).toEqual({ revoked: true });
    expect(signIn.progress('c1').problem).toBeNull();
    expect(await tokens.state('c1')).toMatchObject({ via: 'plan' });
  });

  it('one connection whose sign-in cannot be removed does not keep the others', async () => {
    connection('c2');
    await through('c1');
    await through('c2');
    const remove = container.secrets.delete.bind(container.secrets);
    container.secrets.delete = (ref) => (ref === codexPlanRef('c1') ? Promise.reject(new Error('disk full')) : remove(ref));
    for (const id of ['c1', 'c2']) container.store.connections.delete(id);
    await signIn.forgetGone();
    expect(await kept('c1')).not.toBeNull();
    expect(await kept('c2')).toBeNull();
    expect(tokens.orphans()).toEqual(['c1']);
    expect(logged.join()).toContain('disk full');
  });

  it('sends the token nowhere but to OpenAI', async () => {
    const elsewhere = await fakeOpenAi();
    try {
      await through();
      openai.revocationEndpoint = elsewhere.revocationEndpoint;
      expect(await signIn.signOut('c1')).toEqual({ revoked: false });
      expect(elsewhere.revoked).toEqual([]);
      expect(await kept()).toBeNull();
    } finally {
      await elsewhere.close();
    }
  });
});

describe('the routes', () => {
  withRealContainer();
  const app = (): Hono => createApp(container, { corsOrigins: [DESKTOP], token: 'launch-token' });
  const call = async (method: string, path: string, headers: Record<string, string> = { Origin: DESKTOP }, body?: unknown) => {
    const res = await app().request(path, { method, headers: { Authorization: 'Bearer launch-token', 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text || 'null') as Record<string, unknown> };
  };
  const SIGN_IN = '/api/codex/sign-in/c1';

  it('no token appears in logs, errors or API responses', async () => {
    const said: string[] = [];
    const ask = async (method: string, path: string) => {
      const res = await call(method, path);
      said.push(res.text);
      return res;
    };
    const start = async () => {
      const url = String((await ask('POST', SIGN_IN)).json['url']);
      said.push((await visit(openai.agree(url))).body);
    };
    await start();
    expect((await ask('GET', SIGN_IN)).json).toEqual({ account: { via: 'plan', email: 'someone@example.com' }, waiting: false, problem: null, canChange: true });
    await start();
    for (const path of ['/api/connections', '/api/connections/c1', '/api/settings', '/api/codex/install']) await ask('GET', path);
    // Failures, with OpenAI repeating what it was sent.
    openai.onToken = (form, res) => {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: `bad ${JSON.stringify(form)}`, message: JSON.stringify(form) } }));
      return true;
    };
    await start();
    await ask('GET', SIGN_IN);
    const record = (await kept())!;
    await tokens.keep('c1', { ...record, tokens: { ...record.tokens!, expiresAt: 0 } });
    await tokens.current('c1').catch((err: unknown) => said.push(String(err), JSON.stringify(err), (err as Error).stack ?? '', String((err as Error).cause)));
    await ask('POST', '/api/codex/sign-out/c1');
    const all = [...said, ...logged].join('\n');
    expect(openai.handedOut.length).toBeGreaterThan(6);
    for (const secret of openai.handedOut) expect(all).not.toContain(secret);
  });

  it('starts, cancels and signs out only from the desktop app’s window at this machine', async () => {
    await through();
    for (const headers of [{}, { Origin: 'http://127.0.0.1:4747' }] as Record<string, string>[]) {
      for (const [method, path] of [['POST', SIGN_IN], ['DELETE', SIGN_IN], ['POST', '/api/codex/sign-out/c1']] as const) {
        expect((await call(method, path, headers)).status).toBe(403);
      }
    }
    expect(await call('GET', SIGN_IN, {})).toMatchObject({ status: 200, json: { canChange: false } });
    // Came in as a phone or a paired machine would.
    const desk = app();
    container.atThisMachine = () => false;
    for (const method of ['GET', 'POST', 'DELETE']) {
      expect((await desk.request(SIGN_IN, { method, headers: { Authorization: 'Bearer launch-token', Origin: DESKTOP } })).status).toBe(403);
    }
    expect(await kept()).not.toBeNull();
    expect(signIn.progress('c1').waiting).toBe(false);
  });

  it('gives the plan usage Codex told of, and where to see it on ChatGPT when signed in with the plan', async () => {
    const USAGE = '/api/codex/usage/c1';
    const seeAt = 'https://chatgpt.com/settings/usage';
    const planUsage = vi.fn(async (): Promise<PlanUsage | null> => null);
    container.engine = { planUsage } as unknown as Container['engine'];
    expect((await call('GET', USAGE)).json).toEqual({ usage: null, seeAt: null });
    await through();
    // As the plan route always is: no figures, so only the page.
    expect((await call('GET', USAGE)).json).toEqual({ usage: null, seeAt });
    const usage = { fetchedAt: 1, windows: [{ id: 'five_hour', label: '5-hour', percent: 7, resetsAt: null }] };
    planUsage.mockResolvedValue(usage);
    expect((await call('GET', USAGE)).json).toEqual({ usage, seeAt });
    expect(planUsage).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'c1' }));
    // An API key has no plan to look at.
    await signIn.signOut('c1');
    await container.secrets.set('key-ref', 'sk-test');
    container.store.connections.update('c1', { secretRef: 'key-ref' });
    planUsage.mockResolvedValue(null);
    expect((await call('GET', USAGE)).json).toEqual({ usage: null, seeAt: null });
    expect((await call('GET', '/api/codex/usage/nope')).status).toBe(404);
  });

  it('says so for a connection that is not there or not Codex', async () => {
    connection('other', { kind: 'openai' });
    expect((await call('POST', '/api/codex/sign-in/nope')).status).toBe(404);
    expect((await call('POST', '/api/codex/sign-in/other')).status).toBe(400);
    expect((await call('GET', '/api/codex/sign-in/nope')).status).toBe(404);
  });

  it('cancels', async () => {
    await call('POST', SIGN_IN);
    expect((await call('GET', SIGN_IN)).json).toMatchObject({ waiting: true });
    expect((await call('DELETE', SIGN_IN)).status).toBe(204);
    expect((await call('GET', SIGN_IN)).json).toMatchObject({ waiting: false, problem: null });
  });

  it('deleting the connection, or making it another kind, removes and revokes its sign-in', async () => {
    connection('c2');
    await through('c1');
    await through('c2');
    expect((await call('DELETE', '/api/connections/c1')).status).toBe(204);
    expect(await kept('c1')).toBeNull();
    expect((await call('PATCH', '/api/connections/c2', { Origin: DESKTOP }, { kind: 'openai' })).status).toBe(200);
    expect(await kept('c2')).toBeNull();
    await vi.waitFor(() => expect(openai.revoked).toHaveLength(2));
  });
});

describe('between machines', () => {
  withRealContainer();
  it('a sign-in never travels with its connection, whatever the connection says', async () => {
    await through();
    container.store.connections.update('c1', { secretRef: codexPlanRef('c1') });
    const syncer = new Syncer({ store: container.store, secrets: container.secrets, peers: container.peers! });
    const batch = await syncer.changesFor(0, 2000);
    expect(batch.rows.some((row) => row.tbl === 'connection' && row.id === 'c1')).toBe(true);
    const sent = JSON.stringify(batch);
    for (const secret of openai.handedOut) expect(sent).not.toContain(secret);
    expect(sent).not.toContain('secret":"{');
  });

  it('a connection another machine deleted loses its sign-in here', async () => {
    await through();
    container.store.connections.delete('c1');
    container.events!.emit({ type: 'sync-applied', nodeId: 'laptop', changed: 1 });
    await vi.waitFor(async () => expect(await kept()).toBeNull());
    await vi.waitFor(() => expect(openai.revoked).toHaveLength(1));
  });
});
