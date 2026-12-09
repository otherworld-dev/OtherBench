import type { AppRemote } from '../types/code.js';

/**
 * Where an app's repo is on a Gitea (or Forgejo) server, worked out from its
 * git remotes, for the Git tab's issues and pull requests on an app that has
 * no GitHub repo. Nothing here talks to a server: it only reads addresses.
 *
 * A remote on github.com is never one. Any other host might be a Gitea, and
 * OtherBench can't tell from the address, so the server only ever calls a
 * host the user has saved an access token for on this machine: saving the
 * token is what says "this host is a Gitea, and you may use this token there".
 */

/** A repo on a Gitea server: the host its API is on, and the owner and name. */
export interface GiteaRepo {
  /** Lower-cased host, with its port for an `https://` remote that names one. */
  host: string;
  owner: string;
  repo: string;
}

const HOST = '[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?';
const SEGMENT = '[A-Za-z0-9._-]+';

/** A host as OtherBench will call one: a name or address, with an optional port, and nothing that could be a path, a user or an option. */
export function isGiteaHost(value: string): boolean {
  return value.length <= 253 && new RegExp(`^${HOST}(?::\\d{1,5})?$`).test(value) && !value.includes('..');
}

/**
 * The Gitea repo a remote's address names, or null: an `https://host[:port]/owner/name`,
 * `ssh://[user@]host[:port]/owner/name` or `user@host:owner/name` address that
 * isn't on github.com, with exactly an owner and a name (a trailing `.git` or
 * `/` is dropped). The API is always reached over https, so an ssh remote's
 * own port is left off: it is the ssh port, not the web one.
 */
export function giteaRepoFromRemote(url: string): GiteaRepo | null {
  const u = url.trim();
  let host: string | undefined;
  let path: string | undefined;
  let m = new RegExp(`^https://(${HOST}(?::\\d{1,5})?)/(.+)$`).exec(u);
  if (m) {
    host = m[1];
    path = m[2];
  } else if ((m = new RegExp(`^ssh://(?:[^@/\\s]+@)?(${HOST})(?::\\d{1,5})?/(.+)$`).exec(u))) {
    host = m[1];
    path = m[2];
  } else if ((m = new RegExp(`^[^@/\\s]+@(${HOST}):(.+)$`).exec(u))) {
    host = m[1];
    path = m[2];
  }
  if (!host || !path) return null;
  host = host.toLowerCase();
  if (host === 'github.com' || host.endsWith('.github.com') || !isGiteaHost(host)) return null;
  const parts = new RegExp(`^(${SEGMENT})/(${SEGMENT}?)(?:\\.git)?/?$`).exec(path.replace(/\.git\/?$/, ''));
  if (!parts || !parts[1] || !parts[2]) return null;
  if (parts[1] === '.' || parts[1] === '..' || parts[2] === '.' || parts[2] === '..') return null;
  return { host, owner: parts[1], repo: parts[2] };
}

/** The app's Gitea repo among its remotes: `origin` first, then the first that names one. */
export function giteaRepoFromRemotes(remotes: readonly AppRemote[]): GiteaRepo | null {
  const origin = remotes.find((r) => r.name === 'origin');
  const fromOrigin = origin ? giteaRepoFromRemote(origin.url) : null;
  if (fromOrigin) return fromOrigin;
  for (const r of remotes) {
    const found = giteaRepoFromRemote(r.url);
    if (found) return found;
  }
  return null;
}
