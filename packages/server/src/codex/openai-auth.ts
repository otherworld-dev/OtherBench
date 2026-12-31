import { createPublicKey, verify, type JsonWebKey } from 'node:crypto';

/** Where OpenAI's sign-in lives. Only a test passes others, to a constructor: nothing a user or a setting can reach. */
export interface OpenAiEndpoints {
  /** Exactly what an ID token names as its issuer; revoking only ever goes to this same address. */
  issuer: string;
  authorize: string;
  token: string;
  jwks: string;
  configuration: string;
}

export const OPENAI: OpenAiEndpoints = {
  issuer: 'https://auth.openai.com',
  authorize: 'https://auth.openai.com/api/accounts/authorize',
  token: 'https://auth.openai.com/api/accounts/oauth/token',
  jwks: 'https://auth.openai.com/.well-known/jwks.json',
  configuration: 'https://auth.openai.com/.well-known/openid-configuration',
};

/** What a token is for. */
export const RESOURCE = 'https://api.openai.com/v1';
/** The part of a grant that lets the ChatGPT plan pay for it. */
export const PLAN_SCOPE = 'chatgpt.tokens.use.direct';

const TIMEOUT_MS = 20_000;
/** How far this computer's clock may be behind or ahead when an ID token's expiry is checked. */
const CLOCK_SKEW_MS = 60_000;

/** OpenAI said no. `code` is its error code when that is a plain word: nothing else of the answer is kept, as it could hold a token. */
export class OpenAiRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null
  ) {
    super(`OpenAI refused (${status}${code === null ? '' : `, ${code}`}).`);
  }
}

/** OpenAI couldn't be reached, or its answer made no sense. The cause is left out: a fetch error can carry the request. */
export class OpenAiUnavailable extends Error {}

export interface Grant {
  accessToken: string;
  refreshToken: string | null;
  idToken: string | null;
  scope: string;
  /** ms since 1970. */
  expiresAt: number;
  earliestRefreshAt: number | null;
}

/** The calls OtherBench makes to OpenAI's sign-in service. No token is ever in an error from here. */
export class OpenAiAuth {
  constructor(
    readonly endpoints: OpenAiEndpoints = OPENAI,
    readonly now: () => number = Date.now
  ) {}

  exchange(fields: { code: string; verifier: string; redirectUri: string; clientId: string }): Promise<Grant> {
    return this.grant({ grant_type: 'authorization_code', code: fields.code, code_verifier: fields.verifier, redirect_uri: fields.redirectUri, client_id: fields.clientId, resource: RESOURCE });
  }

  refresh(clientId: string, refreshToken: string): Promise<Grant> {
    return this.grant({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken, resource: RESOURCE });
  }

  /** Whether OpenAI took the refresh token back. Never throws. */
  async revoke(clientId: string, refreshToken: string): Promise<boolean> {
    try {
      const endpoint = (await this.json(this.endpoints.configuration))['revocation_endpoint'];
      // The token goes only to where it came from, whatever the page says.
      if (typeof endpoint !== 'string' || new URL(endpoint).origin !== new URL(this.endpoints.issuer).origin) return false;
      const res = await this.send(endpoint, { token: refreshToken, token_type_hint: 'refresh_token', client_id: clientId });
      await res.body?.cancel();
      return res.ok;
    } catch {
      return false;
    }
  }

  /** Checks an ID token as OpenID Connect asks, and gives the email in it. Throws when anything is off. */
  async checkIdToken(jwt: string, expected: { clientId: string; nonce: string }): Promise<{ email: string | null }> {
    const { keys } = await this.json(this.endpoints.jwks);
    const bad = (what: string): OpenAiUnavailable => new OpenAiUnavailable(`OpenAI's proof of who signed in is not right (${what}).`);
    const [head, body, signature, ...more] = jwt.split('.');
    if (!head || !body || !signature || more.length > 0) throw bad('form');
    const header = decoded(head);
    const claims = decoded(body);
    if (!header || !claims) throw bad('form');
    // One algorithm, whatever the token asks for.
    if (header['alg'] !== 'RS256') throw bad('algorithm');
    const key = (Array.isArray(keys) ? (keys as (JsonWebKey & { kid?: unknown })[]) : []).find((k) => k?.kid === header['kid'] && k?.kty === 'RSA');
    if (header['kid'] === undefined || !key || !signedBy(key, `${head}.${body}`, signature)) throw bad('signature');
    if (claims['iss'] !== this.endpoints.issuer) throw bad('issuer');
    if (![claims['aud']].flat().includes(expected.clientId) || (claims['azp'] !== undefined && claims['azp'] !== expected.clientId)) throw bad('audience');
    if (typeof claims['exp'] !== 'number' || claims['exp'] * 1000 <= this.now() - CLOCK_SKEW_MS) throw bad('expiry');
    if (claims['nonce'] !== expected.nonce) throw bad('nonce');
    return { email: typeof claims['email'] === 'string' ? claims['email'] : null };
  }

  private async grant(fields: Record<string, string>): Promise<Grant> {
    const res = await this.send(this.endpoints.token, fields);
    const said = await jsonOf(res);
    if (res.status >= 500) throw new OpenAiUnavailable(`OpenAI's sign-in is not working right now (${res.status}).`);
    if (!res.ok) throw new OpenAiRefused(res.status, codeOf(said));
    const { access_token: access, refresh_token: refresh, id_token: id, expires_in: seconds, scope, earliest_refresh_at: earliest } = said;
    if (typeof access !== 'string' || access === '' || typeof seconds !== 'number' || !(seconds > 0)) throw new OpenAiUnavailable("OpenAI's answer had no usable token in it.");
    return {
      accessToken: access,
      refreshToken: typeof refresh === 'string' && refresh !== '' ? refresh : null,
      idToken: typeof id === 'string' ? id : null,
      scope: typeof scope === 'string' ? scope : '',
      expiresAt: this.now() + seconds * 1000,
      earliestRefreshAt: typeof earliest === 'number' ? earliest * 1000 : null,
    };
  }

  private async json(url: string): Promise<Record<string, unknown>> {
    const res = await this.send(url);
    if (!res.ok) throw new OpenAiUnavailable(`OpenAI's sign-in is not working right now (${res.status}).`);
    return jsonOf(res);
  }

  private async send(url: string, form?: Record<string, string>): Promise<Response> {
    try {
      // Never follows a redirect: what is sent could be a token. A record of strings is sent form-encoded.
      return await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), ...(form ? { method: 'POST', body: new URLSearchParams(form) } : {}) });
    } catch {
      throw new OpenAiUnavailable("OpenAI couldn't be reached. Check the internet connection and try again.");
    }
  }
}

async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  const value: unknown = await res.json().catch(() => null);
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

/** `{error: "invalid_grant"}`, `{error: {code}}` or `{code}`. */
function codeOf(said: Record<string, unknown>): string | null {
  const error = said['error'];
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : (error ?? said['code']);
  return typeof code === 'string' && /^[a-z_]{1,60}$/.test(code) ? code : null;
}

function decoded(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function signedBy(jwk: JsonWebKey, text: string, signature: string): boolean {
  try {
    return verify('RSA-SHA256', Buffer.from(text), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}
