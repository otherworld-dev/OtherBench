import { giteaRepoFromRemotes, isGiteaHost, type GiteaRepo } from '@otherbench/core/domain/gitea.js';
import { usableRemotes } from '@otherbench/core/domain/app-remotes.js';
import type { App } from '@otherbench/core/ports/store.js';
import type { AppGiteaInfo, GiteaErrorCode, GiteaHostView, IssueDetail, IssueSummary, PullDetail, PullSummary } from '@otherbench/core/types/code.js';
import type { Container } from '../container.js';
import { remoteOpts } from './app-repo.js';

/**
 * Issues and pull requests from a Gitea (or Forgejo) server, for the Git tab
 * on an app whose repo isn't on GitHub. GitHub goes through the machine's own
 * `gh`, which holds its own sign-in; Gitea has no such tool, so this talks to
 * the server's API with an access token the user saves per host.
 *
 *  - The token lives only in the SecretStore (`gitea-token:<host>`), on this
 *    machine. It is never synced, returned to the UI, logged or put in an
 *    error message. The hosts that have one, with the account each belongs
 *    to, are a machine-local value in `app_setting` (GITEA_HOSTS_KEY).
 *  - A host is only ever called when this machine has a token saved for
 *    exactly that host. An app's remotes can arrive from a paired machine by
 *    sync, so without this a synced address could make the server call any
 *    host; with it, the user has said "this host is a Gitea, use this token
 *    there", and the token goes nowhere else.
 *  - Always https, to the host as saved, never following a redirect (which
 *    would carry the token to another address), with a time limit.
 *  - Owner, name and numbers are checked and only ever path segments.
 */

export const GITEA_HOSTS_KEY = 'giteaHosts';
const secretRef = (host: string): string => `gitea-token:${host}`;

const TIMEOUT_MS = 20_000;
const LIST_LIMIT = 50;

export class GiteaError extends Error {
  constructor(
    readonly code: GiteaErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'GiteaError';
  }
}

export type GiteaFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect: 'error'; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

/** The hosts this machine has a token for, as stored. Anything malformed is read as none. */
export function giteaHosts(container: Container): GiteaHostView[] {
  const value = container.store.settings.getValue(GITEA_HOSTS_KEY);
  if (!Array.isArray(value)) return [];
  const out: GiteaHostView[] = [];
  for (const item of value as unknown[]) {
    const { host, login } = (item && typeof item === 'object' ? item : {}) as { host?: unknown; login?: unknown };
    if (typeof host === 'string' && isGiteaHost(host) && typeof login === 'string' && !out.some((h) => h.host === host)) out.push({ host, login });
  }
  return out;
}

/** The app's repo on a Gitea server, from its stored remotes, and whether this machine can call that host. Null when it has none. */
export async function appGitea(container: Container, app: App): Promise<AppGiteaInfo | null> {
  const repo = giteaRepoFromRemotes(usableRemotes(app, remoteOpts(container)));
  if (!repo) return null;
  const saved = giteaHosts(container).find((h) => h.host === repo.host);
  const hasToken = saved !== undefined && Boolean(await container.secrets.get(secretRef(repo.host)));
  return { ...repo, hasToken, login: hasToken ? (saved?.login ?? null) : null };
}

function checkPart(value: string, what: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(value) || value === '.' || value === '..') throw new GiteaError('gitea-failed', `"${value}" is not ${what} OtherBench will ask a Gitea server about.`);
}

function checkNumber(n: number): void {
  if (!Number.isInteger(n) || n <= 0) throw new GiteaError('gitea-failed', `"${String(n)}" is not an issue or pull request number.`);
}

interface RawUser {
  login?: string;
}
interface RawIssue {
  number: number;
  title?: string;
  state?: string;
  user?: RawUser | null;
  labels?: { name?: string }[] | null;
  comments?: number;
  created_at?: string;
  updated_at?: string;
  html_url?: string;
  body?: string | null;
}
interface RawPull extends RawIssue {
  merged?: boolean;
  draft?: boolean;
  mergeable?: boolean;
  head?: { ref?: string } | null;
  base?: { ref?: string } | null;
}
interface RawComment {
  user?: RawUser | null;
  body?: string | null;
  created_at?: string;
}

function issueSummary(r: RawIssue): IssueSummary {
  return {
    number: r.number,
    title: r.title ?? '',
    state: r.state === 'closed' ? 'closed' : 'open',
    author: r.user?.login ?? '',
    labels: (r.labels ?? []).map((l) => l.name ?? '').filter((l) => l !== ''),
    comments: r.comments ?? 0,
    createdAt: r.created_at ?? '',
    updatedAt: r.updated_at ?? '',
    url: r.html_url ?? '',
  };
}

function pullSummary(r: RawPull): PullSummary {
  return {
    number: r.number,
    title: r.title ?? '',
    state: r.merged === true ? 'merged' : r.state === 'closed' ? 'closed' : 'open',
    draft: r.draft === true,
    author: r.user?.login ?? '',
    branch: r.head?.ref ?? '',
    base: r.base?.ref ?? '',
    // Gitea's checks and reviews aren't read here.
    checks: 'none',
    review: '',
    comments: r.comments ?? 0,
    createdAt: r.created_at ?? '',
    updatedAt: r.updated_at ?? '',
    url: r.html_url ?? '',
  };
}

const commentsOf = (raw: RawComment[]): { author: string; body: string; createdAt: string }[] =>
  raw.map((c) => ({ author: c.user?.login ?? '', body: c.body ?? '', createdAt: c.created_at ?? '' }));

export type GiteaService = ReturnType<typeof giteaService>;

/** The Gitea calls, over an injected fetch so tests never reach a server. `token` is the caller's to supply, per host. */
export function giteaService(doFetch: GiteaFetch) {
  async function call<T>(host: string, token: string, method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    if (!isGiteaHost(host)) throw new GiteaError('gitea-failed', `"${host}" is not a host OtherBench will call.`);
    if (token === '') throw new GiteaError('gitea-no-token', `No access token is saved for ${host} on this machine.`);
    let res: { status: number; text(): Promise<string> };
    try {
      res = await doFetch(`https://${host}/api/v1${path}`, {
        method,
        headers: { Accept: 'application/json', Authorization: `token ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // A redirect would carry the token to wherever it points; refused instead.
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      // The reason only: never the URL's query or anything that could hold the token.
      const why = err instanceof Error && err.name === 'TimeoutError' ? 'it did not answer in time' : 'it could not be reached';
      throw new GiteaError('gitea-failed', `Couldn't ask ${host}: ${why}.`);
    }
    if (res.status === 401 || res.status === 403) throw new GiteaError('gitea-auth', `${host} refused the access token saved for it. Save a new one.`);
    if (res.status === 404) throw new GiteaError('gitea-not-found', `${host} has nothing at that address. The repository may be private to another account, or not on this server.`);
    if (res.status < 200 || res.status >= 300) throw new GiteaError('gitea-failed', `${host} answered ${res.status}.`);
    try {
      const text = await res.text();
      return (text === '' ? null : JSON.parse(text)) as T;
    } catch {
      throw new GiteaError('gitea-failed', `${host} sent an answer that wasn't JSON. It may not be a Gitea server.`);
    }
  }

  const repoPath = (r: GiteaRepo): string => {
    checkPart(r.owner, 'an owner');
    checkPart(r.repo, 'a repository');
    return `/repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}`;
  };
  const listOf = <T>(value: T[] | null): T[] => {
    if (!Array.isArray(value)) throw new GiteaError('gitea-failed', "The server's answer wasn't a list. It may not be a Gitea server.");
    return value;
  };

  return {
    /** The account a token belongs to: how a token is checked before it is saved. */
    async whoami(host: string, token: string): Promise<string> {
      const user = await call<RawUser | null>(host, token, 'GET', '/user');
      if (!user || typeof user.login !== 'string' || user.login === '') throw new GiteaError('gitea-failed', `${host} didn't say whose token that is. It may not be a Gitea server.`);
      return user.login;
    },
    async issues(r: GiteaRepo, token: string, state: 'open' | 'closed'): Promise<IssueSummary[]> {
      const raw = listOf(await call<RawIssue[] | null>(r.host, token, 'GET', `${repoPath(r)}/issues?type=issues&state=${state}&limit=${LIST_LIMIT}`));
      return raw.map(issueSummary).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    },
    async issue(r: GiteaRepo, token: string, n: number): Promise<IssueDetail> {
      checkNumber(n);
      const raw = await call<RawIssue | null>(r.host, token, 'GET', `${repoPath(r)}/issues/${n}`);
      if (!raw) throw new GiteaError('gitea-not-found', `There is no issue #${n} in ${r.owner}/${r.repo}.`);
      const comments = listOf(await call<RawComment[] | null>(r.host, token, 'GET', `${repoPath(r)}/issues/${n}/comments`));
      return { ...issueSummary(raw), body: raw.body ?? '', commentList: commentsOf(comments) };
    },
    async pulls(r: GiteaRepo, token: string, state: 'open' | 'closed'): Promise<PullSummary[]> {
      const raw = listOf(await call<RawPull[] | null>(r.host, token, 'GET', `${repoPath(r)}/pulls?state=${state}&limit=${LIST_LIMIT}`));
      return raw.map(pullSummary).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    },
    async pull(r: GiteaRepo, token: string, n: number): Promise<PullDetail> {
      checkNumber(n);
      const raw = await call<RawPull | null>(r.host, token, 'GET', `${repoPath(r)}/pulls/${n}`);
      if (!raw) throw new GiteaError('gitea-not-found', `There is no pull request #${n} in ${r.owner}/${r.repo}.`);
      // A pull request's conversation is its issue's.
      const comments = listOf(await call<RawComment[] | null>(r.host, token, 'GET', `${repoPath(r)}/issues/${n}/comments`));
      return { ...pullSummary(raw), body: raw.body ?? '', mergeable: raw.mergeable === true ? 'mergeable' : raw.mergeable === false ? 'conflicting' : 'unknown', commentList: commentsOf(comments) };
    },
    /** A comment on an issue or a pull request (they share numbers and a conversation). */
    async comment(r: GiteaRepo, token: string, n: number, body: string): Promise<void> {
      checkNumber(n);
      if (body.trim() === '') throw new GiteaError('gitea-failed', 'A comment needs some text.');
      await call<unknown>(r.host, token, 'POST', `${repoPath(r)}/issues/${n}/comments`, { body });
    },
  };
}

let realGitea: GiteaService | null = null;
/** The container's Gitea service (a test's fake), else the real one over global fetch. */
export function giteaOf(container: Container): GiteaService {
  if (container.gitea) return container.gitea;
  realGitea ??= giteaService((url, init) => fetch(url, init));
  return realGitea;
}

/** The token saved for a host on this machine, or '' (which the service refuses as `gitea-no-token`). */
export async function giteaToken(container: Container, host: string): Promise<string> {
  if (!giteaHosts(container).some((h) => h.host === host)) return '';
  return (await container.secrets.get(secretRef(host))) ?? '';
}

/** Checks the token with the server, then saves it for the host with the account it belongs to. */
export async function saveGiteaToken(container: Container, host: string, token: string): Promise<GiteaHostView> {
  if (!isGiteaHost(host)) throw new GiteaError('gitea-failed', `"${host}" is not a host OtherBench will call.`);
  const login = await giteaOf(container).whoami(host, token);
  await container.secrets.set(secretRef(host), token);
  const saved: GiteaHostView = { host, login };
  container.store.settings.setValue(GITEA_HOSTS_KEY, [...giteaHosts(container).filter((h) => h.host !== host), saved]);
  return saved;
}

export async function removeGiteaToken(container: Container, host: string): Promise<void> {
  await container.secrets.delete(secretRef(host));
  container.store.settings.setValue(
    GITEA_HOSTS_KEY,
    giteaHosts(container).filter((h) => h.host !== host)
  );
}
