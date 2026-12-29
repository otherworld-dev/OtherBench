import { lstatSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { win32 } from 'node:path';

/**
 * Whether asking git about a folder would make this machine contact another
 * one. The git safety rules ask before anyone has approved the command, and
 * on Windows only opening `\\host\share` signs in to that host with the
 * user's name and password hash. So what git would follow is read here
 * first, as plain files and without git: the `.git` it would find, the
 * folders a `.git` file and `commondir` name, the config files the
 * repository includes, the work tree and the store of refs it names, the
 * objects it borrows, and every link on the way to them.
 *
 * It finds the repository as git does and stops there. What the user's own
 * config says is theirs. A repository on a share is fine when the folder
 * asked about is on that share too. A drive letter mapped to a share counts
 * as local: the user connected it.
 */

/** Where a link points, null for anything else. Throws when there is nothing there. */
export function linkTarget(path: string): string | null {
  return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null;
}

export interface NetworkGitOptions {
  /** The `key`, `value` pairs of one config file, its includes not followed. */
  readConfig(file: string): Promise<[string, string][]>;
  linkTarget?: typeof linkTarget;
}

/** What git opens in a repository to say which branch it is on. */
const OPENED = ['HEAD', 'commondir', 'config', 'config.worktree', 'packed-refs', 'reftable', 'refs/heads', 'refs/remotes', 'objects/pack', 'objects/info/alternates'];
const MAX_LINKS = 40;
/** Included config files and borrowed object folders, in all. */
const MAX_NAMED = 200;
const MAX_FILE = 1_000_000;

/** Throws when git, asked about `dir`, would be led to another machine, or that can't be told. */
export async function refuseNetworkGit(dir: string, options: NetworkGitOptions): Promise<void> {
  // Elsewhere `//host/x` is an ordinary folder.
  if (process.platform === 'win32') await new Check(dir, options).run();
}

class Check {
  /** The share the folder asked about is on, if it is on one. */
  private readonly share: string | null;
  private readonly readLink: typeof linkTarget;
  private readonly named = new Set<string>();

  constructor(
    private readonly dir: string,
    private readonly options: NetworkGitOptions
  ) {
    this.share = isNetworkPath(dir) ? shareOf(dir) : null;
    this.readLink = options.linkTarget ?? linkTarget;
  }

  async run(): Promise<void> {
    // git may search upwards from the folder as it is named, or from where it really is.
    for (const from of new Set([win32.resolve(this.dir), this.follow(this.dir)])) {
      for (let at = from; ; at = win32.dirname(at)) {
        if (await this.found(at)) break;
        if (win32.dirname(at) === at) break;
      }
    }
  }

  /** Checks the repository git would find in this folder. False when it would look further up. */
  private async found(folder: string): Promise<boolean> {
    const dotGit = this.follow(win32.join(folder, '.git'));
    const text = this.read(dotGit);
    if (text !== null) {
      // A file ends the search, whatever is in it.
      if (text.startsWith('gitdir: ')) await this.repository(this.namedFolder(text.slice('gitdir: '.length), folder));
      return true;
    }
    if (await this.repository(dotGit)) return true;
    // git also looks whether the folder itself is a repository, before it refuses to use one it finds so.
    await this.repository(this.follow(folder));
    return false;
  }

  /** Checks one repository's own folder and the one it shares with its other work trees. False when git wouldn't take it for one. */
  private async repository(gitDir: string): Promise<boolean> {
    const head = this.read(this.follow(win32.join(gitDir, 'HEAD')));
    if (head === null) return false;
    const common = this.read(this.follow(win32.join(gitDir, 'commondir')));
    const shared = common === null ? gitDir : this.namedFolder(common, gitDir);
    // git's own white space: with any other after `ref:` it takes the folder for no repository, and looks further up.
    const ref = /^ref:[ \t\r\n]*(refs\/[^ \t\r\n\\:]+)/.exec(head)?.[1];
    for (const place of new Set([gitDir, shared])) {
      for (const name of ref === undefined ? OPENED : [...OPENED, ref]) this.follow(win32.join(place, name));
      for (const name of ['config', 'config.worktree']) await this.config(win32.join(place, name), place);
    }
    const objects = win32.join(shared, 'objects');
    this.alternates(objects);
    return (ref !== undefined || /^[\da-f]{40}/i.test(head)) && isFolder(this.follow(objects)) && isFolder(this.follow(win32.join(shared, 'refs')));
  }

  /** The folder a `.git` file or `commondir` names. One that isn't there may be read otherwise by git than here. */
  private namedFolder(text: string, base: string): string {
    const folder = this.follow(text.replace(/[\r\n]+$/, ''), base);
    if (!isFolder(folder)) throw new Error("The folder this repository's .git names is not there.");
    return folder;
  }

  /** A config file's work tree, store of refs and includes, whether or not an include's condition holds. */
  private async config(path: string, gitDir: string): Promise<void> {
    const file = this.follow(path);
    if (this.isKnown(file)) return;
    const text = this.read(file);
    // Reading one properly takes a git; most have none.
    if (text === null || !/include|worktree|refstorage/i.test(text)) return;
    for (const [key, value] of await this.options.readConfig(file)) {
      if (key === 'core.worktree') this.follow(value, gitDir);
      // `files://<folder>`: git reads the branches there. Only the plain name of a format keeps them in the repository.
      else if (key === 'extensions.refstorage' && value.includes(':')) throw new Error('The repository keeps its branches in a folder of its own choosing.');
      else if (/^include(if\..*)?\.path$/s.test(key)) {
        // `%(prefix)/`, `~name/` and `:(optional)` are git's to expand, and `%(prefix)///host/x` is another machine. No other name read here is expanded.
        if (/^(%\(|:\(|~[^\\/])/.test(value)) throw new Error('The repository includes a file by a name only git can expand.');
        await this.config(this.path(value.replace(/^~(?=[\\/])/, () => homedir()), win32.dirname(file)), gitDir);
      }
    }
  }

  /** The object folders this one borrows from, and those they do. */
  private alternates(objects: string): void {
    const file = this.follow(win32.join(objects, 'info', 'alternates'));
    const text = this.isKnown(file) ? null : this.read(file);
    if (text === null) return;
    for (const line of text.split('\n')) {
      if (line === '' || line.startsWith('#')) continue;
      const quoted = line.startsWith('"');
      if (quoted && line.includes('\\')) throw new Error("The repository's list of borrowed objects can't be read.");
      this.alternates(this.follow(quoted ? line.replace(/^"|"\r?$/g, '') : line, objects));
    }
  }

  private isKnown(file: string): boolean {
    if (this.named.has(file)) return true;
    if (this.named.size >= MAX_NAMED) throw new Error('The repository names too many files to check.');
    this.named.add(file);
    return false;
  }

  /** `to` from `base`, as Windows reads it; throws when that is another machine. */
  private path(to: string, base = this.dir): string {
    // Asked of the text first: resolving `//host` alone makes a local folder of it.
    if (isNetworkPath(to) && shareOf(to) !== this.share) throw elsewhere();
    // git doesn't open every `\\?\C:\...`; without its prefix it is the same file, if that is all it is.
    const isDevice = /^[\\/]{2}[?.][\\/]/.test(to);
    const plain = isDevice ? to.slice(4) : to;
    const parts = plain.split(/[\\/]/);
    // Windows drops a dot or space at the end of a name, at times, and `\??\` is the system's own prefix.
    if (/^[\\/]\?\?[\\/]/.test(to) || (isDevice && (!/^[A-Za-z]:[\\/]/.test(plain) || parts.includes('..'))) || parts.some((p) => p !== '.' && p !== '..' && /[. ]$/.test(p))) {
      throw new Error('The repository names a path Windows could read in more than one way.');
    }
    const full = win32.resolve(base, plain);
    if (isNetworkPath(full) && shareOf(full) !== this.share) throw elsewhere();
    return full;
  }

  /** The same with every link followed, none of them opened before it is known where it goes. What isn't there stays as it is. */
  private follow(to: string, base?: string): string {
    let path = this.path(to, base);
    for (let links = 0; links <= MAX_LINKS; links++) {
      const next = this.firstLink(path);
      if (next === null) return path;
      path = next;
    }
    throw new Error('The links there go round in a circle.');
  }

  /** `path` with the first link in it replaced by where that goes; null when it has none. */
  private firstLink(path: string): string | null {
    const { root } = win32.parse(path);
    const parts = path.slice(root.length).split('\\').filter((p) => p !== '');
    let at = root;
    for (const [i, part] of parts.entries()) {
      const link = win32.join(at, part);
      let target: string | null;
      try {
        target = this.readLink(link);
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
      if (target !== null) return win32.join(this.path(target, at), ...parts.slice(i + 1));
      at = link;
    }
    return null;
  }

  /** A file's text; null when there is no such file. `path` has no links left in it. */
  private read(path: string): string | null {
    try {
      const st = statSync(path);
      if (!st.isFile()) return null;
      if (st.size > MAX_FILE) throw new Error(`${path} is too big to check.`);
      return readFileSync(path, 'utf8');
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }
}

/** `\\host\...` in any spelling. Not `\\?\C:\...`, this machine's own drive. */
function isNetworkPath(path: string): boolean {
  return /^[\\/]{2}/.test(path) && !/^[\\/]{2}[?.][\\/]([A-Za-z]:|Volume\{)/i.test(path);
}

function shareOf(path: string): string {
  return win32.parse(win32.resolve(path).replace(/^\\\\[?.]\\UNC\\/i, '\\\\')).root.toLowerCase();
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function elsewhere(): Error {
  return new Error("This folder's repository leads to another machine, so git wasn't asked about it.");
}
