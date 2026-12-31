import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { OpenAiEndpoints } from '../../src/codex/openai-auth.js';

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/** OpenAI's sign-in service on 127.0.0.1: no test ever contacts the real one. */
export interface FakeOpenAi {
  endpoints: OpenAiEndpoints;
  /** Every form posted to the token endpoint, and to the revocation one. */
  exchanges: Record<string, string>[];
  refreshes: Record<string, string>[];
  revoked: Record<string, string>[];
  headers: IncomingHttpHeaders[];
  /** Everything secret it handed out, to look for where it must not be. */
  handedOut: string[];
  /** Changes to the next ID tokens and grants. */
  claims: Record<string, unknown>;
  header: Record<string, unknown>;
  grant: Record<string, unknown>;
  signingKey: KeyObject;
  /** Answers in place of the token endpoint, or lets it wait. */
  onToken: ((form: Record<string, string>, res: ServerResponse) => boolean | Promise<boolean>) | null;
  revokeStatus: number;
  revocationEndpoint: string;
  /** What the browser would do on the authorize page: the callback address, for a yes. */
  agree(authorizeUrl: string, over?: Record<string, string | null>): string;
  close(): Promise<void>;
}

export async function fakeOpenAi(): Promise<FakeOpenAi> {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const codes = new Map<string, { challenge: string; redirect: string; client: string; nonce: string }>();
  const live = new Set<string>();
  let base = '';
  const secret = (kind: string): string => {
    const value = `${kind}-${randomUUID()}`;
    fake.handedOut.push(value);
    return value;
  };

  const server = createServer((req, res) => {
    void (async () => {
      let raw = '';
      for await (const chunk of req) raw += String(chunk);
      const form = Object.fromEntries(new URLSearchParams(raw));
      const json = (status: number, body: unknown): void => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (req.url === '/jwks') return json(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] });
      if (req.url === '/configuration') return json(200, { issuer: base, revocation_endpoint: fake.revocationEndpoint });
      if (req.url === '/revoke') {
        fake.revoked.push(form);
        live.delete(form['token'] ?? '');
        return json(fake.revokeStatus, {});
      }
      if (req.url !== '/token') return json(404, {});
      fake.headers.push(req.headers);
      const refreshing = form['grant_type'] === 'refresh_token';
      (refreshing ? fake.refreshes : fake.exchanges).push(form);
      if (fake.onToken && (await fake.onToken(form, res))) return;
      if (form['resource'] !== 'https://api.openai.com/v1') return json(400, { error: 'invalid_target' });
      let nonce: string | undefined;
      if (refreshing) {
        // Each refresh token works once.
        if (!live.delete(form['refresh_token'] ?? '')) return json(400, { error: 'invalid_grant' });
      } else {
        const code = codes.get(form['code'] ?? '');
        codes.delete(form['code'] ?? '');
        const challenge = createHash('sha256').update(form['code_verifier'] ?? '').digest('base64url');
        if (!code || code.challenge !== challenge || code.redirect !== form['redirect_uri'] || code.client !== form['client_id']) return json(400, { error: 'invalid_grant' });
        nonce = code.nonce;
      }
      const seconds = Math.floor(Date.now() / 1000);
      const refresh = secret('refresh');
      live.add(refresh);
      const signed = `${b64({ alg: 'RS256', kid: 'k1', ...fake.header })}.${b64({ iss: base, aud: form['client_id'], exp: seconds + 3600, nonce, email: 'someone@example.com', ...fake.claims })}`;
      const idToken = `${signed}.${sign('RSA-SHA256', Buffer.from(signed), fake.signingKey).toString('base64url')}`;
      fake.handedOut.push(idToken);
      json(200, {
        access_token: secret('access'),
        refresh_token: refresh,
        id_token: idToken,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
        earliest_refresh_at: seconds + 54 * 60,
        ...fake.grant,
      });
    })();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const fake: FakeOpenAi = {
    endpoints: { issuer: base, authorize: `${base}/authorize`, token: `${base}/token`, jwks: `${base}/jwks`, configuration: `${base}/configuration` },
    exchanges: [],
    refreshes: [],
    revoked: [],
    headers: [],
    handedOut: [],
    claims: {},
    header: {},
    grant: {},
    signingKey: privateKey,
    onToken: null,
    revokeStatus: 200,
    revocationEndpoint: `${base}/revoke`,
    agree: (authorizeUrl, over = {}) => {
      const asked = new URL(authorizeUrl).searchParams;
      const first = asked.get('client_id') === 'dynamic_agent_client';
      const client = first ? `issued-${randomUUID()}` : asked.get('client_id')!;
      const code = secret('code');
      codes.set(code, { challenge: asked.get('code_challenge')!, redirect: asked.get('redirect_uri')!, client, nonce: asked.get('nonce')! });
      const back = new URL(asked.get('redirect_uri')!);
      for (const [k, v] of Object.entries({ code, state: asked.get('state'), ...(first ? { client_id: client } : {}), ...over })) if (v !== null) back.searchParams.set(k, v);
      return back.href;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
  return fake;
}
