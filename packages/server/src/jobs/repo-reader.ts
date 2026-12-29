import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddonRepoReader, RepoFile } from '@otherbench/addon-api';
import { pathSegments } from '@otherbench/core/domain/agent-tools.js';
import type { RunResult } from '../code/process.js';

/** The biggest file `read` gives. */
export const READ_MAX_BYTES = 1024 * 1024;
const SEARCH_MAX = 200;
const SEARCH_LINE = 400;
const TAGS_MAX = 100;
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * Files that usually hold secrets, by name. They are left out of everything the reader gives, so nothing that asks for
 * a path, or searches, can be shown one. It is a list of the usual names, not a promise that no other file holds a secret.
 */
export function isSecretPath(path: string): boolean {
  if (pathSegments(path).some((s, i, all) => s === '.claude' && all[i + 1] === 'certificates')) return true;
  const name = (path.split('/').pop() ?? '').toLowerCase();
  if (/^\.env($|[.-])/.test(name)) return !/\.(example|sample|template|dist)$/.test(name);
  if (/(^\.envrc|.\.env|\.tfvars(\.json)?)$/.test(name)) return true;
  if (/^wp-config.{0,40}\.php$/.test(name)) return name !== 'wp-config-sample.php';
  if (/\.(pem|key|p8|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg|age|mobileprovision|token)$/.test(name)) return true;
  if (/^(id_(rsa|dsa|ecdsa|ed25519).*|\.netrc|_netrc|\.npmrc|\.pypirc|\.htpasswd|\.git-credentials|\.dockercfg|\.dockerconfigjson|auth\.json|appsettings(\..{1,60})?\.json|\.pgpass|credentials(\..*)?|secrets?(\.(json|ya?ml|toml|ini|txt|env|properties))?|keystore\.properties|key\.properties|local\.properties|google-services\.json|service-?account.*\.json)$/.test(name)) return true;
  return path.toLowerCase().split('/').some((s) => s === '.ssh' || s === '.docker' || s === '.aws' || s === '.gnupg' || s === '.git');
}

export interface RepoReaderDeps {
  /** The folders that may be read (this machine's apps). */
  folders: () => readonly string[];
  baseFor: (o: { appRepo: string; remote: string; baseBranch: string }) => Promise<{ commit: string; fetch: { ok: boolean; note: string } }>;
  /** One hardened git call in an app's repository (JobGit's own). */
  git: (appRepo: string, args: string[]) => Promise<RunResult>;
}

/**
 * Reads an app's repository at one commit (docs/features/addons.md, "Reading a repository"). Only fixed, read-only git
 * commands on objects: `ls-tree`, `cat-file blob`, `grep` over a commit, `for-each-ref`. Never the working tree, the
 * index or a filter. A path is never given to git: it is looked up in the commit's own listing, and the blob read by id.
 */
export class RepoReader implements AddonRepoReader {
  readonly #d: RepoReaderDeps;
  constructor(d: RepoReaderDeps) {
    this.#d = d;
  }

  async open(o: { appRepo: string; remote: string; branch: string }): Promise<{ commit: string; fetch: { ok: boolean; note: string } }> {
    await this.#check(o.appRepo);
    return this.#d.baseFor({ appRepo: o.appRepo, remote: o.remote, baseBranch: o.branch });
  }

  async files(appRepo: string, commit: string): Promise<RepoFile[]> {
    return (await this.#tree(appRepo, commit)).map(({ path, size }) => ({ path, size }));
  }

  async read(appRepo: string, commit: string, path: string): Promise<string> {
    const file = (await this.#tree(appRepo, commit)).find((f) => f.path === path);
    if (!file) throw new Error(`There is no file "${String(path).slice(0, 200)}" to read in this commit.`);
    if (file.size > READ_MAX_BYTES) throw new Error(`${path} is ${file.size} bytes; only files up to ${READ_MAX_BYTES} are read.`);
    const r = await this.#run(appRepo, ['cat-file', 'blob', file.sha], 'Reading the file');
    if (r.includes('\0')) throw new Error(`${path} is not a text file.`);
    return r;
  }

  async search(appRepo: string, commit: string, text: string, max = SEARCH_MAX): Promise<{ path: string; line: number; text: string }[]> {
    if (typeof text !== 'string' || text.trim() === '' || text.length > 200 || /[\r\n\0]/.test(text)) throw new Error('A search is 1 to 200 characters on one line.');
    const listed = new Set((await this.#tree(appRepo, commit)).map((f) => f.path));
    // -e, so the text is never an option; no textconv, so no program a repository names is run.
    const r = await this.#d.git(appRepo, ['grep', '--no-color', '--no-textconv', '-I', '-i', '-n', '-z', '-F', '-e', text, commit]);
    if (r.code === 1) return [];
    if (r.code !== 0) throw new Error('The search failed.');
    const out: { path: string; line: number; text: string }[] = [];
    const limit = Math.max(1, Math.min(SEARCH_MAX, Math.floor(max) || SEARCH_MAX));
    for (const row of r.stdout.split('\n')) {
      const [where, line, ...rest] = row.split('\0');
      if (!where?.startsWith(`${commit}:`) || line === undefined) continue;
      const path = where.slice(commit.length + 1);
      if (!listed.has(path)) continue;
      out.push({ path, line: Number(line), text: rest.join(' ').slice(0, SEARCH_LINE) });
      if (out.length >= limit) break;
    }
    return out;
  }

  async tags(appRepo: string, max = 30): Promise<{ name: string; date: string }[]> {
    await this.#check(appRepo);
    const count = Math.max(1, Math.min(TAGS_MAX, Math.floor(max) || 30));
    const out = await this.#run(appRepo, ['for-each-ref', '--sort=-creatordate', `--count=${count}`, '--format=%(refname:strip=2)%09%(creatordate:short)', 'refs/tags'], 'Listing tags');
    return out.split('\n').filter(Boolean).map((l) => {
      const [name = '', date = ''] = l.split('\t');
      return { name, date };
    });
  }

  async #tree(appRepo: string, commit: string): Promise<(RepoFile & { sha: string })[]> {
    await this.#check(appRepo);
    if (!COMMIT.test(commit)) throw new Error('That is not a full commit id.');
    const out = await this.#run(appRepo, ['ls-tree', '-r', '-l', '-z', '--full-tree', commit], 'Listing the files');
    return out.split('\0').flatMap((entry) => {
      // Ordinary files only: not links (120000) or submodules (160000).
      const m = /^100(?:644|755) blob ([0-9a-f]+) +(\d+)\t([\s\S]+)$/.exec(entry);
      return m && !isSecretPath(m[3]!) ? [{ sha: m[1]!, size: Number(m[2]), path: m[3]! }] : [];
    });
  }

  async #run(appRepo: string, args: string[], what: string): Promise<string> {
    const r = await this.#d.git(appRepo, args);
    if (r.code !== 0 || r.timedOut) throw new Error(`${what} failed.`);
    // Half a listing would read as files that aren't there.
    if (r.truncated) throw new Error(`${what} gave too much to read.`);
    return r.stdout;
  }

  /**
   * The folder must be an app's, and the top of its own repository (as the Code tab's git asks too): in a folder inside
   * a bigger one, git would read the whole of it.
   */
  async #check(appRepo: string): Promise<void> {
    const norm = (p: string): string => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
    if (!this.#d.folders().some((f) => norm(f) === norm(appRepo))) throw new Error("That folder isn't one of this machine's apps.");
    const top = (await this.#run(appRepo, ['rev-parse', '--show-toplevel'], 'Finding the repository')).trim();
    let same = false;
    try {
      same = top !== '' && norm(realpathSync.native(top)) === norm(realpathSync.native(appRepo));
    } catch {
      // Not there to compare: refused.
    }
    if (!same) throw new Error("The app's folder isn't the top folder of its repository, so it can't be read.");
  }
}
