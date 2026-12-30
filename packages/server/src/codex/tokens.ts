import { createHmac, randomBytes } from 'node:crypto';
import type { SecretStore } from '@otherbench/core/ports/secret-store.js';
import type { CodexAccount } from '@otherbench/core/types/codex.js';
import type { Connection } from '@otherbench/core/types/config.js';
import { OpenAiAuth, OpenAiRefused } from './openai-auth.js';

/** Refresh when no more than this is left. */
const REFRESH_WITHIN_MS = 5 * 60_000;
/** How long a refresh that failed isn't tried again, while the old token still works. */
const RETRY_AFTER_MS = 30_000;
/** OpenAI's words for a client id it no longer takes: the next sign-in starts afresh, as a new client. */
const CLIENT_GONE: ReadonlySet<string> = new Set(['invalid_client', 'unauthorized_client']);
/** Those, and its words for a refresh token that will never work again. */
const SIGN_IN_AGAIN: ReadonlySet<string> = new Set([...CLIENT_GONE, 'invalid_grant', 'refresh_token_expired', 'refresh_token_reused', 'refresh_token_invalidated']);
/** Machine-local: the connections with a plan sign-in, as a SecretStore can't say what it holds. */
const SIGNED_IN_KEY = 'codexPlanConnections';

/** The SecretStore reference of a connection's ChatGPT sign-in. Sync only ever reads and writes `conn:` ones (peer/syncer.ts), so it stays on this machine. */
export function codexPlanRef(connectionId: string): string {
  return `codex-plan:${connectionId}`;
}

/** There is nothing to give out: never signed in, signed out, or OpenAI ended it. */
export class CodexSignedOut extends Error {
  /** The engine knows it by this. */
  override readonly name = 'CodexSignedOut';

  constructor(message = 'Codex is not signed in. Sign in with ChatGPT, or add an API key, in Settings.') {
    super(message);
  }
}

/** What is kept for a ChatGPT sign-in, whole, under one reference. A change is a new object: it is also how a stale answer is told. */
export interface PlanRecord {
  /** The client id OpenAI issued this sign-in, used to sign in again too. Null once OpenAI no longer takes it. */
  readonly clientId: string | null;
  readonly email: string | null;
  /** Null once OpenAI ended the sign-in: only signing in again helps. */
  readonly tokens: { readonly access: string; readonly refresh: string; readonly expiresAt: number; readonly earliestRefreshAt: number | null } | null;
}

/** What is left to revoke at OpenAI. `refreshToken` waits for a refresh that was under way. */
export interface LeftToRevoke {
  clientId: string;
  refreshToken: () => Promise<string | null>;
}

export interface CodexTokensDeps {
  secrets: SecretStore;
  settings: { getValue(key: string): unknown; setValue(key: string, value: unknown): void };
  connection(id: string): Pick<Connection, 'kind' | 'secretRef'> | null;
  /** Tests: a fake OpenAI, and a clock. */
  auth?: OpenAiAuth;
}

/**
 * Each connection's ChatGPT sign-in, and the token to use now.
 *
 * A refresh token works once and using it twice signs the user out, so a record is refreshed by one call that everyone
 * else waits for, and the new one is stored before its access token is given to anyone. What can't be closed: if this
 * computer dies after OpenAI changed the token and before it was stored (or OpenAI's answer is lost on the way), the
 * next refresh is refused and the user sees "expired" and signs in again. Nothing else is lost.
 *
 * The records are held here once read, so signing out takes effect at once, whatever is still being read or written.
 */
export class CodexTokens {
  private readonly auth: OpenAiAuth;
  /** Null: read, and there is none. */
  private readonly records = new Map<string, PlanRecord | null>();
  private readonly stored = new WeakSet<PlanRecord>();
  private readonly storing = new Map<PlanRecord, Promise<void>>();
  /** Each ends with the newest refresh token, or null when OpenAI ended the sign-in. */
  private readonly refreshing = new Map<PlanRecord, Promise<string | null>>();
  private readonly retryAt = new WeakMap<PlanRecord, number>();
  /** Signed out, but still in the SecretStore as removing it failed: given to nothing but another `take`. */
  private readonly unremoved = new Map<string, LeftToRevoke>();
  /** Signed out, but neither read nor removed: only another `take`, or a newer sign-in, reads it again. */
  private readonly unread = new Set<string>();
  /** The API key each connection last gave out, as a mark that says nothing of it outside this run. */
  private readonly keyMarks = new Map<string, string>();
  private readonly salt = randomBytes(32);

  constructor(private readonly deps: CodexTokensDeps) {
    this.auth = deps.auth ?? new OpenAiAuth();
  }

  async state(connectionId: string): Promise<CodexAccount> {
    const record = await this.record(connectionId);
    if (record) return record.tokens ? { via: 'plan', email: record.email } : { via: 'expired' };
    return (await this.apiKey(connectionId)) === null ? { via: 'none' } : { via: 'api_key' };
  }

  /** The token to call OpenAI with now. `expiresAt` (ms since 1970) is null for an API key. Throws `CodexSignedOut`. */
  async current(connectionId: string): Promise<{ token: string; expiresAt: number | null }> {
    await this.record(connectionId);
    // Read again with nothing awaited before it is acted on.
    const record = this.usable(connectionId);
    if (!record) {
      const key = await this.apiKey(connectionId);
      if (key === null) throw new CodexSignedOut();
      this.keyMarks.set(connectionId, createHmac('sha256', this.salt).update(key).digest('hex'));
      return { token: key, expiresAt: null };
    }
    if (!record.tokens) throw new CodexSignedOut('The ChatGPT sign-in has ended. Sign in again in Settings.');
    // Also one whose storing failed before: it is never given out unstored.
    await this.store(connectionId, record);
    if (this.records.get(connectionId) !== record) return this.current(connectionId);
    const { access, expiresAt, earliestRefreshAt } = record.tokens;
    const now = this.auth.now();
    const allowedAt = Math.max(earliestRefreshAt ?? 0, this.retryAt.get(record) ?? 0);
    if (expiresAt - now < REFRESH_WITHIN_MS && (now >= allowedAt || now >= expiresAt)) {
      try {
        await this.refresh(connectionId, record);
      } catch (err) {
        // It couldn't be refreshed just now, but this one still works for a little.
        if (this.records.get(connectionId) !== record || expiresAt <= this.auth.now()) throw err;
        this.retryAt.set(record, this.auth.now() + RETRY_AFTER_MS);
      }
    }
    // Refreshed, signed out or signed in again meanwhile: what holds now counts.
    if (this.records.get(connectionId) !== record) return this.current(connectionId);
    return { token: access, expiresAt };
  }

  /** Who the last token `current` gave for this connection was for: the same as long as that is, and no token itself. */
  account(connectionId: string): string {
    const record = this.usable(connectionId);
    return record ? `plan ${record.clientId ?? ''} ${record.email ?? ''}` : `key ${this.keyMarks.get(connectionId) ?? ''}`;
  }

  /** Whether `current` would give the API key: there is no ChatGPT sign-in, not even one that has ended. */
  usesKey(connectionId: string): boolean {
    return this.usable(connectionId) === null;
  }

  /** The record as it is kept, for signing in again. Never for a route. */
  async record(connectionId: string): Promise<PlanRecord | null> {
    if (!this.records.has(connectionId)) {
      const read = await this.read(connectionId);
      // Signed in or out while it was read: that is newer.
      if (!this.records.has(connectionId)) {
        this.records.set(connectionId, read);
        if (read) this.stored.add(read);
      }
    }
    return this.records.get(connectionId) ?? null;
  }

  /** Keeps a new sign-in. False when the connection is gone, or was signed out before it was stored. */
  async keep(connectionId: string, record: PlanRecord): Promise<boolean> {
    if (!this.isCodex(connectionId)) return false;
    const before = this.records.get(connectionId);
    // One signed out of that is still in the SecretStore: this is written over it, so it is revoked then.
    let older = this.unremoved.get(connectionId) ?? null;
    this.records.set(connectionId, record);
    try {
      this.list(connectionId, true);
      if (this.unread.has(connectionId)) {
        older = leftOf(await this.read(connectionId).catch(() => null));
        if (this.records.get(connectionId) !== record) {
          this.revokeOlder(older, record);
          return false;
        }
      }
      await this.store(connectionId, record);
    } catch (err) {
      if (this.records.get(connectionId) === record) {
        if (before === undefined) this.records.delete(connectionId);
        else this.records.set(connectionId, before);
      } else this.revokeOlder(older, record);
      throw err;
    }
    this.unread.delete(connectionId);
    // Signed out again meanwhile, it can hold this very sign-in: that one stays.
    if (this.unremoved.get(connectionId) === older) this.unremoved.delete(connectionId);
    this.revokeOlder(older, record);
    return this.records.get(connectionId) === record;
  }

  /**
   * Forgets a sign-in at once, and gives what is `left` to revoke at OpenAI. With a `failure` it is still in the
   * SecretStore: what is left is revoked all the same, and taking it again gives it again. `unread`: it couldn't be
   * read, so it is removed (one that never can be read must not stay for good) but can't be revoked.
   */
  async take(connectionId: string): Promise<{ left: LeftToRevoke | null; unread: boolean; failure: unknown }> {
    let found: PlanRecord | null = null;
    let unread = false;
    if (!this.records.has(connectionId) || this.unread.has(connectionId)) {
      try {
        found = await this.read(connectionId);
      } catch (err) {
        console.error('[otherbench-server] could not read a Codex sign-in to revoke it:', err);
        unread = true;
      }
    }
    // One signed in while it was read is newer.
    const held = this.records.get(connectionId) ?? null;
    if (held) unread = false;
    const record = held ?? found;
    this.records.set(connectionId, null);
    if (unread) this.unread.add(connectionId);
    else this.unread.delete(connectionId);
    const left = leftOf(record, record ? this.refreshing.get(record) : undefined) ?? this.unremoved.get(connectionId) ?? null;
    if (left) this.unremoved.set(connectionId, left);
    try {
      await this.deps.secrets.delete(codexPlanRef(connectionId));
    } catch (err) {
      return { left, unread, failure: err ?? new Error('unknown') };
    }
    this.unread.delete(connectionId);
    if (this.unremoved.get(connectionId) === left) this.unremoved.delete(connectionId);
    // Unless it was signed in again while that ran.
    if (!this.records.get(connectionId)) this.list(connectionId, false);
    return { left, unread, failure: null };
  }

  /** The connections with a sign-in here that are gone, or are no longer Codex. */
  orphans(): string[] {
    return this.listed().filter((id) => !this.isCodex(id));
  }

  /** Resolves when no refreshed token is waiting to be stored: OtherBench waits for it before it closes. */
  async settled(): Promise<void> {
    await Promise.allSettled([...this.refreshing.values(), ...this.storing.values()]);
  }

  isCodex(connectionId: string): boolean {
    return this.deps.connection(connectionId)?.kind === 'codex';
  }

  /** Not waited for, and it never fails. */
  private revokeOlder(older: LeftToRevoke | null, newer: PlanRecord): void {
    void older?.refreshToken().then((token) => token !== null && token !== newer.tokens?.refresh && this.auth.revoke(older.clientId, token));
  }

  private async read(connectionId: string): Promise<PlanRecord | null> {
    return recordOf(await this.deps.secrets.get(codexPlanRef(connectionId)));
  }

  private usable(connectionId: string): PlanRecord | null {
    return this.isCodex(connectionId) ? (this.records.get(connectionId) ?? null) : null;
  }

  private async apiKey(connectionId: string): Promise<string | null> {
    const connection = this.deps.connection(connectionId);
    return connection?.kind === 'codex' && connection.secretRef ? this.deps.secrets.get(connection.secretRef) : null;
  }

  private refresh(connectionId: string, record: PlanRecord): Promise<string | null> {
    let running = this.refreshing.get(record);
    if (!running) {
      running = this.refreshNow(connectionId, record).finally(() => this.refreshing.delete(record));
      this.refreshing.set(record, running);
    }
    return running;
  }

  private async refreshNow(connectionId: string, record: PlanRecord): Promise<string | null> {
    const { clientId, tokens } = record;
    if (clientId === null || tokens === null) return null;
    const { refresh } = tokens;
    let next: PlanRecord;
    try {
      const grant = await this.auth.refresh(clientId, refresh);
      next = { ...record, tokens: { access: grant.accessToken, refresh: grant.refreshToken ?? refresh, expiresAt: grant.expiresAt, earliestRefreshAt: grant.earliestRefreshAt } };
    } catch (err) {
      if (!(err instanceof OpenAiRefused) || !SIGN_IN_AGAIN.has(err.code ?? '')) throw err;
      next = { ...record, clientId: CLIENT_GONE.has(err.code ?? '') ? null : clientId, tokens: null };
    }
    // Signed out, deleted or signed in again while OpenAI answered: nothing of this is written.
    if (this.records.get(connectionId) === record) {
      this.records.set(connectionId, next);
      await this.store(connectionId, next);
    }
    return next.tokens?.refresh ?? null;
  }

  /**
   * Writes a record once. Called only for the record held at that moment and with nothing awaited in between, so that a
   * removal asked for afterwards also comes afterwards in the SecretStore, which works in order.
   */
  private store(connectionId: string, record: PlanRecord): Promise<void> {
    if (this.stored.has(record)) return Promise.resolve();
    let running = this.storing.get(record);
    if (!running) {
      running = this.deps.secrets
        .set(codexPlanRef(connectionId), JSON.stringify(record))
        .then(() => void this.stored.add(record))
        .finally(() => this.storing.delete(record));
      this.storing.set(record, running);
    }
    return running;
  }

  private listed(): string[] {
    const ids = this.deps.settings.getValue(SIGNED_IN_KEY);
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  }

  private list(connectionId: string, signedIn: boolean): void {
    const ids = this.listed();
    if (ids.includes(connectionId) === signedIn) return;
    this.deps.settings.setValue(SIGNED_IN_KEY, signedIn ? [...ids, connectionId] : ids.filter((id) => id !== connectionId));
  }
}

function leftOf(record: PlanRecord | null, refreshing?: Promise<string | null>): LeftToRevoke | null {
  if (!record?.clientId) return null;
  const last = record.tokens?.refresh ?? null;
  return { clientId: record.clientId, refreshToken: () => refreshing?.catch(() => last) ?? Promise.resolve(last) };
}

/** Null for none, or for one that makes no sense. */
function recordOf(text: string | null): PlanRecord | null {
  if (text === null) return null;
  let value: Partial<Record<keyof PlanRecord, unknown>> | null;
  try {
    value = JSON.parse(text) as typeof value;
  } catch {
    return null;
  }
  if (!value || (typeof value.clientId !== 'string' && value.clientId !== null)) return null;
  const tokens = value.tokens as PlanRecord['tokens'] | undefined;
  const whole = value.clientId !== null && typeof tokens?.access === 'string' && typeof tokens.refresh === 'string' && typeof tokens.expiresAt === 'number';
  return { clientId: value.clientId, email: typeof value.email === 'string' ? value.email : null, tokens: whole ? tokens : null };
}
