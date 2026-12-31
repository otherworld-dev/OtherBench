import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeSecretStore } from '@otherbench/core/testing/fakes.js';
import { OpenAiAuth, OpenAiUnavailable } from '../src/codex/openai-auth.js';
import { CodexSignedOut, CodexTokens, codexPlanRef, type PlanRecord } from '../src/codex/tokens.js';
import { fakeOpenAi, type FakeOpenAi } from './fixtures/fake-openai.js';

const HOUR = 3_600_000;
const MINUTE = 60_000;

/** A SecretStore whose writes can be held back or made to fail. */
class SlowSecrets extends FakeSecretStore {
  beforeSet: (() => Promise<void> | void) | null = null;
  override async set(ref: string, value: string): Promise<void> {
    await this.beforeSet?.();
    await super.set(ref, value);
  }
}

let openai: FakeOpenAi;
let secrets: SlowSecrets;
let connections: Map<string, { kind: 'codex' | 'openai'; secretRef: string | null }>;
let values: Map<string, unknown>;
let clock: number;
let tokens: CodexTokens;

const open = (): CodexTokens =>
  new CodexTokens({
    secrets,
    settings: { getValue: (key) => values.get(key) ?? null, setValue: (key, value) => void values.set(key, value) },
    connection: (id) => connections.get(id) ?? null,
    auth: new OpenAiAuth(openai.endpoints, () => clock),
  });
const kept = async (id = 'c1'): Promise<PlanRecord | null> => JSON.parse((await secrets.get(codexPlanRef(id))) ?? 'null') as PlanRecord | null;

/** A sign-in with `left` ms on its access token, whose refresh token the fake OpenAI takes. */
async function signedIn(left: number, over: Partial<NonNullable<PlanRecord['tokens']>> = {}): Promise<PlanRecord> {
  openai.onToken = (_form, res) => {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ access_token: `access-new-${openai.refreshes.length}`, refresh_token: `refresh-new-${openai.refreshes.length}`, expires_in: 3600, scope: '' }));
    return true;
  };
  const record: PlanRecord = { clientId: 'issued', email: 'someone@example.com', tokens: { access: 'access-old', refresh: 'refresh-old', expiresAt: clock + left, earliestRefreshAt: null, ...over } };
  expect(await tokens.keep('c1', record)).toBe(true);
  return record;
}
const answer = (status: number, body: unknown): void => {
  openai.onToken = (_form, res) => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    return true;
  };
};
/** Holds OpenAI's next answers back until `go` is called. */
function held(): { asked: Promise<void>; go: () => void } {
  const then = openai.onToken!;
  let go!: () => void;
  let asked!: () => void;
  const gate = new Promise<void>((done) => (go = done));
  const seen = new Promise<void>((done) => (asked = done));
  openai.onToken = async (form, res) => {
    asked();
    await gate;
    return then(form, res);
  };
  return { asked: seen, go };
}

beforeEach(async () => {
  openai = await fakeOpenAi();
  secrets = new SlowSecrets();
  connections = new Map([['c1', { kind: 'codex', secretRef: null }]]);
  values = new Map();
  clock = Date.now();
  tokens = open();
});
afterEach(() => openai.close());

describe('what a connection is signed in with', () => {
  it('is the plan first, then the API key, then nothing', async () => {
    expect(await tokens.state('c1')).toEqual({ via: 'none' });
    await expect(tokens.current('c1')).rejects.toBeInstanceOf(CodexSignedOut);
    await expect(tokens.current('c1')).rejects.toMatchObject({ name: 'CodexSignedOut' });
    connections.set('c1', { kind: 'codex', secretRef: 'conn:c1' });
    await secrets.set('conn:c1', 'sk-key');
    expect(await tokens.state('c1')).toEqual({ via: 'api_key' });
    expect(await tokens.current('c1')).toEqual({ token: 'sk-key', expiresAt: null });
    await signedIn(HOUR);
    expect(await tokens.state('c1')).toEqual({ via: 'plan', email: 'someone@example.com' });
    expect(await tokens.current('c1')).toEqual({ token: 'access-old', expiresAt: clock + HOUR });
  });

  it('outlives a restart', async () => {
    await signedIn(HOUR);
    tokens = open();
    expect(await tokens.state('c1')).toEqual({ via: 'plan', email: 'someone@example.com' });
    expect(await tokens.current('c1')).toMatchObject({ token: 'access-old' });
  });

  it('gives nothing for a connection that is gone or is another kind', async () => {
    await signedIn(HOUR);
    connections.set('c1', { kind: 'openai', secretRef: 'conn:c1' });
    await secrets.set('conn:c1', 'sk-key');
    await expect(tokens.current('c1')).rejects.toBeInstanceOf(CodexSignedOut);
    connections.clear();
    await expect(tokens.current('c1')).rejects.toBeInstanceOf(CodexSignedOut);
  });
});

describe('refreshing', () => {
  it('waits for five minutes left and for the time OpenAI allows it', async () => {
    await signedIn(6 * MINUTE);
    await tokens.current('c1');
    await signedIn(4 * MINUTE, { earliestRefreshAt: clock + MINUTE });
    expect(await tokens.current('c1')).toMatchObject({ token: 'access-old' });
    expect(openai.refreshes).toHaveLength(0);
    clock += MINUTE;
    expect(await tokens.current('c1')).toEqual({ token: 'access-new-1', expiresAt: clock + HOUR });
    expect(openai.refreshes).toEqual([{ grant_type: 'refresh_token', client_id: 'issued', refresh_token: 'refresh-old', resource: 'https://api.openai.com/v1' }]);
  });

  it('refreshes one that has run out, whatever the time OpenAI allows it says (a wrong clock)', async () => {
    await signedIn(-1, { earliestRefreshAt: clock + HOUR });
    expect(await tokens.current('c1')).toMatchObject({ token: 'access-new-1' });
  });

  it('ten calls at once near expiry make one refresh', async () => {
    await signedIn(MINUTE);
    const got = await Promise.all(Array.from({ length: 10 }, () => tokens.current('c1')));
    expect(new Set(got.map((t) => t.token))).toEqual(new Set(['access-new-1']));
    expect(openai.refreshes).toHaveLength(1);
  });

  it('the new refresh token is stored before the access token is handed out', async () => {
    await signedIn(MINUTE);
    let store!: () => void;
    const storing = new Promise<void>((started) => {
      secrets.beforeSet = () => {
        started();
        return new Promise<void>((done) => (store = done));
      };
    });
    let given = 0;
    const first = tokens.current('c1').then(() => given++);
    await storing;
    const second = tokens.current('c1').then(() => given++);
    await new Promise((done) => setTimeout(done, 30));
    expect(given).toBe(0);
    expect((await kept())?.tokens?.refresh).toBe('refresh-old');
    store();
    await Promise.all([first, second]);
    expect((await kept())?.tokens?.refresh).toBe('refresh-new-1');
    expect(openai.refreshes).toHaveLength(1);
  });

  it('a new token that could not be stored is not handed out, and is stored by the next call', async () => {
    await signedIn(MINUTE);
    secrets.beforeSet = () => Promise.reject(new Error('disk full'));
    await expect(tokens.current('c1')).rejects.toThrow('disk full');
    await expect(tokens.current('c1')).rejects.toThrow('disk full');
    secrets.beforeSet = null;
    expect(await tokens.current('c1')).toMatchObject({ token: 'access-new-1' });
    expect((await kept())?.tokens?.refresh).toBe('refresh-new-1');
    expect(openai.refreshes).toHaveLength(1);
  });

  it.each(['invalid_grant', 'refresh_token_expired', 'refresh_token_reused', 'refresh_token_invalidated'])('%s becomes expired', async (code) => {
    await signedIn(MINUTE);
    answer(400, code === 'invalid_grant' ? { error: code } : { error: { code, message: 'refresh-old was used' } });
    await expect(tokens.current('c1')).rejects.toBeInstanceOf(CodexSignedOut);
    expect(await tokens.state('c1')).toEqual({ via: 'expired' });
    await expect(tokens.current('c1')).rejects.toBeInstanceOf(CodexSignedOut);
    expect(openai.refreshes).toHaveLength(1);
    // What signing in again needs is kept, and the dead tokens aren't.
    expect(await kept()).toEqual({ clientId: 'issued', email: 'someone@example.com', tokens: null });
    tokens = open();
    expect(await tokens.state('c1')).toEqual({ via: 'expired' });
  });

  it('a network failure or 503 keeps the record', async () => {
    await signedIn(-1);
    const before = await kept();
    for (const fail of [() => answer(503, { error: 'invalid_grant' }), () => answer(429, {}), () => answer(200, {}), () => (openai.onToken = (_form, res) => (res.destroy(), true))]) {
      fail();
      await expect(tokens.current('c1')).rejects.not.toBeInstanceOf(CodexSignedOut);
      expect(await kept()).toEqual(before);
      expect(await tokens.state('c1')).toMatchObject({ via: 'plan' });
    }
  });

  it('a refresh that fails while the old token still works hands that out, and is tried again after 30 seconds', async () => {
    await signedIn(MINUTE);
    answer(503, {});
    const old = { token: 'access-old', expiresAt: clock + MINUTE };
    expect(await tokens.current('c1')).toEqual(old);
    clock += 29_000;
    expect(await tokens.current('c1')).toEqual(old);
    expect(openai.refreshes).toHaveLength(1);
    clock += 1_000;
    expect(await tokens.current('c1')).toEqual(old);
    expect(openai.refreshes).toHaveLength(2);
    // Run out: there is nothing else to give, so no waiting.
    clock += 29_999;
    await tokens.current('c1');
    clock += 1;
    await expect(tokens.current('c1')).rejects.toBeInstanceOf(OpenAiUnavailable);
    expect(openai.refreshes).toHaveLength(3);
  });

  it.each(['invalid_client', 'unauthorized_client'])('%s becomes expired, and the client id OpenAI no longer takes is dropped', async (error) => {
    await signedIn(MINUTE);
    answer(401, { error });
    await expect(tokens.current('c1')).rejects.toBeInstanceOf(CodexSignedOut);
    expect(await kept()).toEqual({ clientId: null, email: 'someone@example.com', tokens: null });
    tokens = open();
    expect(await tokens.state('c1')).toEqual({ via: 'expired' });
  });

  it('never follows a redirect with the refresh token', async () => {
    await signedIn(-1);
    let followed = false;
    openai.onToken = (form, res) => {
      if (openai.refreshes.length > 1) followed = true;
      void form;
      res.writeHead(307, { location: openai.endpoints.token }).end();
      return true;
    };
    await expect(tokens.current('c1')).rejects.toBeInstanceOf(OpenAiUnavailable);
    expect(followed).toBe(false);
  });
});

describe('a removal that fails', () => {
  it('gives the token to nobody but a retry, which can still revoke it', async () => {
    await signedIn(HOUR);
    const remove = secrets.delete.bind(secrets);
    secrets.delete = () => Promise.reject(new Error('disk full'));
    const first = await tokens.take('c1');
    expect(first.failure).toEqual(new Error('disk full'));
    expect(await first.left!.refreshToken()).toBe('refresh-old');
    await expect(tokens.current('c1')).rejects.toBeInstanceOf(CodexSignedOut);
    expect(await tokens.record('c1')).toBeNull();
    secrets.delete = remove;
    const second = await tokens.take('c1');
    expect(second.failure).toBeNull();
    expect(await second.left!.refreshToken()).toBe('refresh-old');
    expect(await kept()).toBeNull();
    expect(await tokens.take('c1')).toEqual({ left: null, unread: false, failure: null });
  });

  /** A sign-in newer than the one `signedIn` made. */
  const newer = (): PlanRecord => ({ clientId: 'issued-2', email: null, tokens: { access: 'access-newer', refresh: 'refresh-newer', expiresAt: clock + HOUR, earliestRefreshAt: null } });
  const revokedTokens = () => openai.revoked.map((r) => r['token']);

  it('is revoked when a newer sign-in is written over it', async () => {
    await signedIn(HOUR);
    const remove = secrets.delete.bind(secrets);
    secrets.delete = () => Promise.reject(new Error('disk full'));
    await tokens.take('c1');
    secrets.delete = remove;
    expect(await tokens.keep('c1', newer())).toBe(true);
    await expect.poll(revokedTokens).toEqual(['refresh-old']);
    expect(await (await tokens.take('c1')).left!.refreshToken()).toBe('refresh-newer');
  });

  it('is revoked when a newer sign-in is written over it, though it could not be read before', async () => {
    await signedIn(HOUR);
    tokens = open();
    const { get, delete: remove } = { get: secrets.get.bind(secrets), delete: secrets.delete.bind(secrets) };
    secrets.get = () => Promise.reject(new Error('locked'));
    secrets.delete = () => Promise.reject(new Error('locked'));
    await tokens.take('c1');
    Object.assign(secrets, { get, delete: remove });
    expect(await tokens.keep('c1', newer())).toBe(true);
    await expect.poll(revokedTokens).toEqual(['refresh-old']);
  });

  it('of a sign-in still being stored leaves that one to a retry', async () => {
    let store!: () => void;
    secrets.beforeSet = () => new Promise<void>((done) => (store = done));
    const keeping = tokens.keep('c1', newer());
    const remove = secrets.delete.bind(secrets);
    secrets.delete = () => Promise.reject(new Error('disk full'));
    await tokens.take('c1');
    store();
    expect(await keeping).toBe(false);
    secrets.delete = remove;
    expect(await (await tokens.take('c1')).left!.refreshToken()).toBe('refresh-newer');
  });

  it('a sign-in stored while the old one was being removed stays listed', async () => {
    await signedIn(HOUR);
    const remove = secrets.delete.bind(secrets);
    let go!: () => void;
    secrets.delete = async (ref) => {
      await remove(ref);
      await new Promise<void>((done) => (go = done));
    };
    const taking = tokens.take('c1');
    await expect.poll(() => typeof go).toBe('function');
    expect(await tokens.keep('c1', newer())).toBe(true);
    go();
    await taking;
    connections.clear();
    expect(tokens.orphans()).toEqual(['c1']);
  });
});

describe('a refresh under way', () => {
  it('writes nothing back once signed out, and gives its new refresh token to be revoked', async () => {
    await signedIn(MINUTE);
    const wait = held();
    const using = tokens.current('c1');
    using.catch(() => undefined);
    await wait.asked;
    const taken = await tokens.take('c1');
    expect(await kept()).toBeNull();
    wait.go();
    await expect(using).rejects.toBeInstanceOf(CodexSignedOut);
    expect(await taken.left!.refreshToken()).toBe('refresh-new-1');
    expect(await kept()).toBeNull();
    expect(await tokens.state('c1')).toEqual({ via: 'none' });
  });

  it('is removed even when it was being stored as the user signed out', async () => {
    await signedIn(MINUTE);
    let store!: () => void;
    // Works in order, as the real one does.
    let queue = Promise.resolve();
    const remove = secrets.delete.bind(secrets);
    secrets.delete = (ref) => (queue = queue.then(() => remove(ref)));
    const storing = new Promise<void>((started) => {
      secrets.beforeSet = () => {
        started();
        return (queue = new Promise<void>((done) => (store = done)));
      };
    });
    const using = tokens.current('c1');
    using.catch(() => undefined);
    await storing;
    const taking = tokens.take('c1');
    await Promise.resolve();
    store();
    expect(await (await taking).left!.refreshToken()).toBe('refresh-new-1');
    await expect(using).rejects.toBeInstanceOf(CodexSignedOut);
    expect(await kept()).toBeNull();
  });

  it('does not write over a newer sign-in, whose token is then handed out', async () => {
    await signedIn(MINUTE);
    const wait = held();
    const using = tokens.current('c1');
    await wait.asked;
    await tokens.keep('c1', { clientId: 'issued', email: null, tokens: { access: 'access-newer', refresh: 'refresh-newer', expiresAt: clock + HOUR, earliestRefreshAt: null } });
    wait.go();
    expect(await using).toMatchObject({ token: 'access-newer' });
    await tokens.settled();
    expect((await kept())?.tokens?.refresh).toBe('refresh-newer');
  });

  it('is waited for before closing', async () => {
    await signedIn(MINUTE);
    const wait = held();
    void tokens.current('c1');
    await wait.asked;
    const settled = tokens.settled();
    wait.go();
    await settled;
    expect((await kept())?.tokens?.refresh).toBe('refresh-new-1');
  });
});
