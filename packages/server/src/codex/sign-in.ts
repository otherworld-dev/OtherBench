import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenAiAuth, OpenAiRefused, OpenAiUnavailable, PLAN_SCOPE, RESOURCE } from './openai-auth.js';
import type { CodexTokens, LeftToRevoke } from './tokens.js';

const WAIT_MS = 10 * 60_000;
/** Machine-local: how this machine names itself to OpenAI, the same each time. */
const HOST_ID_KEY = 'codexHostId';
const SCOPE = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
/** What the first sign-in on a connection is sent as; OpenAI answers with a client id of its own. */
const NEW_CLIENT = 'dynamic_agent_client';

// All a browser is ever shown: fixed text, never anything from the address it came to.
const SIGNED_IN = 'Signed in. You can close this tab and go back to OtherBench.';
const NOT_SIGNED_IN = 'Sign-in did not work. Go back to OtherBench.';
const NOT_VALID = 'This sign-in is not valid any more. Go back to OtherBench.';

/** Why a sign-in didn't work, in words that can be shown. */
export class CodexSignInProblem extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 | 500 | 502 = 502
  ) {
    super(message);
  }
}

export interface CodexSignInDeps {
  tokens: CodexTokens;
  settings: { getValue(key: string): unknown; setValue(key: string, value: unknown): void };
  /** Tests: a fake OpenAI, and a shorter wait. */
  auth?: OpenAiAuth;
  waitMs?: number;
}

interface Attempt {
  connectionId: string;
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
  /** The client id of the sign-in this connection had when this one started. */
  clientId: string | null;
  server: Server | null;
  timer: ReturnType<typeof setTimeout> | null;
  answered: boolean;
}

const random = (): string => randomBytes(32).toString('base64url');

/**
 * Signing in to Codex with a ChatGPT plan, in the system's browser. OpenAI sends the browser back to a listener that is
 * on 127.0.0.1 for this one sign-in only. A connection has one sign-in at a time and the newest wins: anything that
 * finishes after it was overtaken, cancelled, signed out or its connection deleted saves nothing.
 */
export class CodexSignIn {
  private readonly auth: OpenAiAuth;
  private readonly attempts = new Map<string, Attempt>();
  private readonly problems = new Map<string, string>();
  private disposed = false;

  constructor(private readonly deps: CodexSignInDeps) {
    this.auth = deps.auth ?? new OpenAiAuth();
  }

  /** OpenAI's address, to open in the browser. Nothing in it says who the user is. */
  async start(connectionId: string): Promise<{ url: string }> {
    if (this.disposed) throw new CodexSignInProblem('OtherBench is closing.', 409);
    if (!this.deps.tokens.isCodex(connectionId)) throw new CodexSignInProblem('Only a Codex connection signs in with ChatGPT.', 400);
    this.cancel(connectionId);
    const attempt: Attempt = { connectionId, state: random(), nonce: random(), verifier: random(), redirectUri: '', clientId: null, server: null, timer: null, answered: false };
    // Taken before anything is awaited, so that the newest is always the one here.
    this.attempts.set(connectionId, attempt);
    try {
      attempt.clientId = (await this.deps.tokens.record(connectionId))?.clientId ?? null;
      const server = createServer((req, res) => this.answer(attempt, req, res));
      await new Promise<void>((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
      attempt.server = server;
    } catch (err) {
      if (this.isCurrent(attempt)) this.attempts.delete(connectionId);
      throw err;
    }
    if (!this.isCurrent(attempt)) {
      this.stop(attempt);
      throw new CodexSignInProblem('That sign-in was cancelled, or a newer one was started.', 409);
    }
    attempt.redirectUri = `http://127.0.0.1:${(attempt.server.address() as AddressInfo).port}/auth/callback`;
    // Neither keeps OtherBench running.
    attempt.server.unref();
    attempt.timer = setTimeout(() => this.fail(attempt, "Nobody signed in within 10 minutes, so OtherBench stopped waiting. Start again when you're ready."), this.deps.waitMs ?? WAIT_MS);
    attempt.timer.unref();
    return { url: this.authorizeUrl(attempt) };
  }

  /** Whether a sign-in is waiting for the browser, and why the last one didn't work. */
  progress(connectionId: string): { waiting: boolean; problem: string | null } {
    return { waiting: this.attempts.has(connectionId), problem: this.problems.get(connectionId) ?? null };
  }

  cancel(connectionId: string): void {
    this.problems.delete(connectionId);
    const attempt = this.attempts.get(connectionId);
    if (!attempt) return;
    this.attempts.delete(connectionId);
    this.stop(attempt);
  }

  /**
   * Signs out here at once, then at OpenAI. `revoked` is false when OpenAI didn't confirm that the old sign-in is dead.
   * Throws when it couldn't be removed from this computer, having tried OpenAI all the same; asking again does both again.
   */
  async signOut(connectionId: string): Promise<{ revoked: boolean }> {
    this.cancel(connectionId);
    const { left, unread, failure } = await this.deps.tokens.take(connectionId);
    const revoked = (await this.revoke(left)) && !unread;
    // A sign-in that finished meanwhile was written over the one that couldn't be removed.
    if (failure === null || (await this.deps.tokens.record(connectionId))) return { revoked };
    console.error('[otherbench-server] could not remove a Codex sign-in:', failure);
    const problem = `The ChatGPT sign-in couldn't be removed from this computer${revoked ? ', but OpenAI has ended it' : ", and OpenAI didn't confirm that it has ended"}. Sign out again.`;
    // Unless a new sign-in was started meanwhile.
    if (!this.attempts.has(connectionId)) this.problems.set(connectionId, problem);
    throw new CodexSignInProblem(problem, 500);
  }

  /** A connection was deleted or is another kind now: as signing out, without waiting for OpenAI. */
  async connectionGone(connectionId: string): Promise<void> {
    this.cancel(connectionId);
    const { left, failure } = await this.deps.tokens.take(connectionId);
    void this.revoke(left);
    if (failure !== null) throw failure;
  }

  /** The same for every connection that went some other way: deleted by a paired machine, or as OtherBench was stopped. */
  async forgetGone(): Promise<void> {
    if (this.disposed) return;
    for (const id of this.attempts.keys()) if (!this.deps.tokens.isCodex(id)) this.cancel(id);
    for (const id of this.deps.tokens.orphans()) {
      await this.connectionGone(id).catch((err: unknown) => console.error(`[otherbench-server] couldn't remove the Codex sign-in of connection ${id}:`, err));
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const id of [...this.attempts.keys()]) this.cancel(id);
  }

  private isCurrent(attempt: Attempt): boolean {
    return this.attempts.get(attempt.connectionId) === attempt;
  }

  private stop(attempt: Attempt): void {
    if (attempt.timer) clearTimeout(attempt.timer);
    // Lets a page that is being answered have its answer.
    attempt.server?.close();
    attempt.server?.closeIdleConnections();
  }

  private fail(attempt: Attempt, problem: string): void {
    if (!this.isCurrent(attempt)) return;
    this.cancel(attempt.connectionId);
    this.problems.set(attempt.connectionId, problem);
  }

  private authorizeUrl({ clientId, redirectUri, state, nonce, verifier }: Attempt): string {
    const url = new URL(this.auth.endpoints.authorize);
    const fields = {
      ...(clientId ? { client_id: clientId } : { client_id: NEW_CLIENT, agent_name_hint: 'OtherBench' }),
      ext_agent_host_id: this.hostId(),
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: SCOPE,
      resource: RESOURCE,
      state,
      nonce,
      code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    };
    for (const [name, value] of Object.entries(fields)) url.searchParams.set(name, value);
    return url.href;
  }

  private hostId(): string {
    const kept = this.deps.settings.getValue(HOST_ID_KEY);
    if (typeof kept === 'string') return kept;
    const id = `urn:uuid:${randomUUID()}`;
    this.deps.settings.setValue(HOST_ID_KEY, id);
    return id;
  }

  private answer(attempt: Attempt, req: IncomingMessage, res: ServerResponse): void {
    const say = (status: number, text: string): void => {
      res
        .writeHead(status, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
          Connection: 'close',
        })
        .end(text);
    };
    const origin = new URL(attempt.redirectUri).origin;
    // Another name for this address is a page elsewhere trying to reach it (DNS rebinding).
    if (`http://${req.headers.host}` !== origin) return say(403, NOT_VALID);
    const [path, query = ''] = (req.url ?? '').split('?', 2) as [string, string?];
    if (req.method !== 'GET') return say(404, NOT_VALID);
    if (path !== '/auth/callback') return say(404, NOT_VALID);
    const got = new URLSearchParams(query);
    // A wrong state is somebody else's visit: the user may still be signing in.
    if (attempt.answered || !this.isCurrent(attempt) || got.get('state') !== attempt.state) return say(400, NOT_VALID);
    attempt.answered = true;
    if (attempt.timer) clearTimeout(attempt.timer);
    void this.finish(attempt, got).then(
      (saved) => say(saved ? 200 : 400, saved ? SIGNED_IN : NOT_VALID),
      (err: unknown) => {
        // One that was overtaken, or that failed as it was stored (which is noted there), changes nothing here.
        const known = err instanceof CodexSignInProblem || err instanceof OpenAiUnavailable || err instanceof OpenAiRefused;
        this.fail(attempt, known ? err.message : 'The sign-in did not work. Try again.');
        say(400, NOT_SIGNED_IN);
      }
    );
  }

  /** False when it was overtaken. Throws why it didn't work. */
  private async finish(attempt: Attempt, got: URLSearchParams): Promise<boolean> {
    const { connectionId } = attempt;
    const error = got.get('error');
    if (error === 'access_denied') throw new CodexSignInProblem("Using ChatGPT with OtherBench wasn't allowed on OpenAI's page, so nothing was changed.");
    if (error !== null) throw new CodexSignInProblem("OpenAI didn't let the sign-in through. Try again.");
    const clientId = got.get('client_id') || attempt.clientId;
    const code = got.get('code');
    if (!clientId || !code) throw new CodexSignInProblem("OpenAI's answer was incomplete, so nothing was changed. Try again.");
    if (attempt.clientId && clientId !== attempt.clientId) throw new CodexSignInProblem('OpenAI answered for a different sign-in than the one this connection has. Sign out first, then sign in again.');

    const grant = await this.auth.exchange({ code, verifier: attempt.verifier, redirectUri: attempt.redirectUri, clientId });
    let kept = false;
    try {
      if (!grant.scope.split(' ').includes(PLAN_SCOPE)) throw new CodexSignInProblem("OpenAI didn't allow the use of your ChatGPT plan. Your plan or your workspace may not include it. You can use an API key instead.");
      if (!grant.idToken || !grant.refreshToken) throw new CodexSignInProblem("OpenAI's answer was incomplete, so nothing was changed. Try again.");
      const { email } = await this.auth.checkIdToken(grant.idToken, { clientId, nonce: attempt.nonce });
      if (!this.isCurrent(attempt)) return false;
      // From here it counts as done: a cancel comes too late, and a sign-out removes it.
      this.cancel(connectionId);
      const tokens = { access: grant.accessToken, refresh: grant.refreshToken, expiresAt: grant.expiresAt, earliestRefreshAt: grant.earliestRefreshAt };
      kept = await this.deps.tokens.keep(connectionId, { clientId, email, tokens }).catch((err: unknown) => {
        console.error('[otherbench-server] could not store a Codex sign-in:', err);
        if (!this.attempts.has(connectionId)) this.problems.set(connectionId, "The sign-in worked but couldn't be stored on this computer. Try again.");
        throw err;
      });
      return kept;
    } finally {
      if (!kept) void this.discard(attempt, { clientId, refreshToken: () => Promise.resolve(grant.refreshToken) }).catch((err: unknown) => console.error('[otherbench-server] could not revoke a Codex sign-in that was not kept:', err));
    }
  }

  /** A grant nobody holds isn't left alive at OpenAI. A sign-in the connection still has, or a newer one, can share its client, so then it is left to run out. */
  private async discard(attempt: Attempt, left: LeftToRevoke): Promise<void> {
    const { connectionId } = attempt;
    // The database may be closed by then, so it isn't asked.
    const gone = !this.disposed && !this.deps.tokens.isCodex(connectionId);
    // An expired one holds nothing at OpenAI.
    const held = !gone && !!(await this.deps.tokens.record(connectionId))?.tokens;
    if (!held && (!this.attempts.has(connectionId) || this.isCurrent(attempt))) await this.revoke(left);
  }

  private async revoke(left: LeftToRevoke | null): Promise<boolean> {
    const token = (await left?.refreshToken()) ?? null;
    // Nothing, or one OpenAI ended itself: there is nothing left to end.
    return left === null || token === null || this.auth.revoke(left.clientId, token);
  }
}
