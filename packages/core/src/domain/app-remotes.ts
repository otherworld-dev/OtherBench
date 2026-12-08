import type { App } from '../ports/store.js';
import type { AppRemote, RemoteDiff } from '../types/code.js';

/**
 * An app's git remotes as OtherBench stores and syncs them (spec
 * 2026-12-08-git-tab-design, Stage 1). They arrive from a form, from a
 * folder's own `git remote -v`, and from a paired machine by sync, and they
 * end up as argv values of `git clone` and `git remote add`, so nothing here
 * trusts where one came from: the same check runs when one is written and
 * again before one is used.
 *
 * A remote's URL is one of three forms and nothing else:
 *
 *  - `https://host[:port]/path`, with no user or password in it;
 *  - `ssh://[user@]host[:port]/path`, with no password;
 *  - scp-style `user@host:path`.
 *
 * That leaves out `file:`, `ext::` (which runs a program), `git:` and `http:`
 * (unauthenticated), local paths, and anything starting with `-`, which git
 * or ssh would read as an option. No credential is ever stored: a URL that
 * carries one is refused, and one read from a folder has it taken out first
 * (`sanitizeRemoteUrl`).
 */

/** Most remotes an app stores. */
export const APP_REMOTES_MAX = 8;
const URL_MAX = 2048;

const HOST = '[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?';
const USER = '[A-Za-z0-9][A-Za-z0-9._-]*';
// A path is anything printable without spaces; an scp-style one can't start with `-` or `/`.
const HTTPS_URL = new RegExp(`^https://${HOST}(?::\\d{1,5})?/[^\\s]+$`);
const SSH_URL = new RegExp(`^ssh://(?:${USER}@)?${HOST}(?::\\d{1,5})?/[^\\s]+$`);
const SCP_URL = new RegExp(`^${USER}@${HOST}:[^\\s/-][^\\s]*$`);

/** A remote's name as git takes one and as it is safe in argv: letters, digits, `.`, `_`, `-`, never a leading `-` or `.`, no `/`. */
export function isRemoteName(value: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(value) && !value.includes('..') && !value.endsWith('.lock') && !value.endsWith('.');
}

/**
 * A local folder as a clone source, for tests only (a bare repo made in the
 * test). Never allowed in a normal run: the server passes `allowLocal` only
 * from a container option no CLI flag sets.
 */
function isLocalPath(value: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\/)[^\0\n\r]*$/.test(value) && !value.startsWith('//') && !value.startsWith('\\\\');
}

/** Whether `url` is a remote OtherBench will store and hand to git. */
export function isRemoteUrl(url: string, opts: { allowLocal?: boolean } = {}): boolean {
  if (url.length === 0 || url.length > URL_MAX || /[\0\n\r]/.test(url)) return false;
  if (opts.allowLocal === true && isLocalPath(url)) return true;
  // Spaces and control characters can't be in a URL, and a leading `-` would be read as an option.
  if (/[\0-\x20\x7f]/.test(url) || url.startsWith('-')) return false;
  return HTTPS_URL.test(url) || SSH_URL.test(url) || SCP_URL.test(url);
}

/**
 * A URL read from a folder's own config, made storable: a user or token in an
 * `https://` URL is dropped (there it is a credential), a password in an
 * `ssh://` one is dropped and its user kept. Null when what's left still
 * isn't a URL OtherBench stores.
 */
export function sanitizeRemoteUrl(raw: string, opts: { allowLocal?: boolean } = {}): string | null {
  let url = raw.trim();
  const https = /^(https:\/\/)[^/@\s]*@(.*)$/i.exec(url);
  if (https) url = `https://${https[2]!}`;
  const ssh = /^(ssh:\/\/)([^/@:\s]+):[^/@\s]*@(.*)$/i.exec(url);
  if (ssh) url = `ssh://${ssh[2]!}@${ssh[3]!}`;
  return isRemoteUrl(url, opts) ? url : null;
}

/**
 * A stored `remotes` value read back: a list of `{ name, url }` with string
 * fields, each name once, at most APP_REMOTES_MAX. Shape only; whether a URL
 * may be used is `usableRemotes`'s to say, since that depends on the caller.
 */
export function parseAppRemotes(value: unknown): AppRemote[] {
  let list: unknown = value;
  if (typeof value === 'string') {
    try {
      list = JSON.parse(value) as unknown;
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const out: AppRemote[] = [];
  for (const item of list) {
    if (out.length === APP_REMOTES_MAX) break;
    if (!item || typeof item !== 'object') continue;
    const { name, url } = item as Record<string, unknown>;
    if (typeof name !== 'string' || typeof url !== 'string') continue;
    if (out.some((r) => r.name === name)) continue;
    out.push({ name, url });
  }
  return out;
}

/** The app's stored remotes that pass the check: what may be shown and handed to git. */
export function usableRemotes(app: Pick<App, 'remotes'>, opts: { allowLocal?: boolean } = {}): AppRemote[] {
  return parseAppRemotes(app.remotes ?? []).filter((r) => isRemoteName(r.name) && isRemoteUrl(r.url, opts));
}

/** A folder's remotes made storable: bad names and URLs left out and named in `skipped`, credentials removed. */
export function storableRemotes(raw: readonly AppRemote[], opts: { allowLocal?: boolean } = {}): { remotes: AppRemote[]; skipped: string[] } {
  const remotes: AppRemote[] = [];
  const skipped: string[] = [];
  for (const r of raw) {
    const url = sanitizeRemoteUrl(r.url, opts);
    if (!isRemoteName(r.name) || url === null || remotes.some((x) => x.name === r.name) || remotes.length === APP_REMOTES_MAX) skipped.push(r.name);
    else remotes.push({ name: r.name, url });
  }
  return { remotes, skipped };
}

/** The remote a clone starts from: the stored choice when it names one, else `origin`, else the first. */
export function pickCloneRemote(remotes: readonly AppRemote[], preferred: string | null | undefined): AppRemote | null {
  return remotes.find((r) => r.name === preferred) ?? remotes.find((r) => r.name === 'origin') ?? remotes[0] ?? null;
}

/** Two URLs for the same repo: a trailing `/` or `.git` doesn't count. */
export function sameRemoteUrl(a: string, b: string): boolean {
  const norm = (u: string): string => u.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  return norm(a) === norm(b);
}

/**
 * How a folder's remotes differ from the app's stored ones: a stored remote
 * the folder lacks, one whose URL is different there, and one the folder has
 * that isn't stored. Empty when they agree.
 */
export function diffRemotes(stored: readonly AppRemote[], here: readonly AppRemote[]): RemoteDiff[] {
  const out: RemoteDiff[] = [];
  for (const s of stored) {
    const h = here.find((x) => x.name === s.name);
    if (!h) out.push({ name: s.name, kind: 'missing-here', stored: s.url, here: null });
    else if (!sameRemoteUrl(s.url, h.url)) out.push({ name: s.name, kind: 'url-differs', stored: s.url, here: h.url });
  }
  for (const h of here) {
    if (!stored.some((s) => s.name === h.name)) out.push({ name: h.name, kind: 'not-stored', stored: null, here: h.url });
  }
  return out;
}

/** A remote as one short line, `host/path`, with the scheme, user and a trailing `.git` left off. */
export function remoteLabel(url: string): string {
  const scp = /^[^@\s/]+@([^:\s]+):(.+)$/.exec(url);
  const rest = scp && !url.includes('://') ? `${scp[1]!}/${scp[2]!}` : url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^[^/@]*@/, '');
  return rest.replace(/\.git$/i, '').replace(/\/+$/, '');
}
