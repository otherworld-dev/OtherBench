import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, type Stats } from 'node:fs';
import { mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, parse } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { systemProgram } from '@otherbench/tools/system-program.js';
import { followLinks } from '../library/local-path.js';
import { isWithin } from '../shared/notes-home.js';

/** The one Codex OtherBench runs: what is downloaded, and the hash the whole download must have. */
export const CODEX = {
  version: '0.180.0',
  url: 'https://registry.npmjs.org/@openai/codex/-/codex-0.180.0-win32-x64.tgz',
  integrity: 'sha512-d2lvL89PG2IqUOoF66EeGOUP9swhXcXDrjcEUqf0oEwa6jUWbGGpi6pnZWugr4UsqsHNcPgMlA5JnHINRH6g0Q==',
  downloadMb: 173,
  unpackedMb: 492,
  licence: 'Apache-2.0',
} as const;

export type CodexInstall =
  | { state: 'missing' }
  | { state: 'installing'; percent: number }
  | { state: 'ready'; exe: string }
  | { state: 'wrong_version'; found: string }
  | { state: 'failed'; reason: string }
  | { state: 'unsupported'; reason: string };

/** A refusal or a failure, in words that can be shown. */
export class CodexInstallProblem extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 | 502 = 409
  ) {
    super(message);
  }
}

export interface CodexInstallerDeps {
  /** Machine-local values: where this machine's Codex is never syncs. */
  settings: { getValue(key: string): unknown; setValue(key: string, value: unknown): void };
  /** OtherBench's own data folder, which is never written over or removed. */
  dataDir: string;
  /** The rest is `CODEX` and this machine; tests set them. */
  url?: string;
  integrity?: string;
  version?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  /** How long the download may send nothing before it is given up. */
  stallMs?: number;
}

const FOLDER_KEY = 'codexFolder';
/** Written inside the folder an install made, with the hash of what it came from. */
const MARKER = '.otherbench-codex.json';
const EXE = ['vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe'];
/** Far above the pinned archive: only stops a wrong server from filling the disk. */
const MAX_DOWNLOAD_BYTES = 400 * 1024 * 1024;
const WINDOWS_ONLY = 'Codex can only be installed on 64-bit Windows (x64).';
/** What an install works in, named so that the next one can tell what a killed one left. */
const LEFT_OVER = /^\.codex-(?:(download)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tgz|unpack-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const NOT_OURS = (path: string): string => `${path} is there already and OtherBench didn't make it, so it is left alone.`;

const run = promisify(execFile);

/**
 * Downloads the pinned Codex into a folder the user chose, checks it by hash and unpacks it to
 * `<folder>\codex-<version>`. Nothing else in the folder is ever written over or removed: `<folder>\homes`
 * holds what belongs to signing in.
 */
export class CodexInstaller {
  private readonly url: string;
  private readonly integrity: string;
  private readonly version: string;
  private readonly supported: boolean;
  private readonly stallMs: number;
  private installing: { percent: number; abort: AbortController } | null = null;
  private removing = false;
  private failure: string | null = null;
  /** The last install asked for, over or not; never rejects. */
  private running: Promise<void> = Promise.resolve();

  constructor(private readonly deps: CodexInstallerDeps) {
    this.url = deps.url ?? CODEX.url;
    this.integrity = deps.integrity ?? CODEX.integrity;
    this.version = deps.version ?? CODEX.version;
    this.supported = (deps.platform ?? process.platform) === 'win32' && (deps.arch ?? process.arch) === 'x64';
    this.stallMs = deps.stallMs ?? 60_000;
  }

  /** Where the last install that worked went, or null. */
  folder(): string | null {
    const value = this.deps.settings.getValue(FOLDER_KEY);
    return typeof value === 'string' ? value : null;
  }

  /** Why the last install since OtherBench started didn't work, or null: also while an earlier one is ready. */
  lastFailure(): string | null {
    return this.failure;
  }

  busy(): 'installing' | 'removing' | null {
    return this.installing ? 'installing' : this.removing ? 'removing' : null;
  }

  /** Worked out from the disk, but for an install that is running, or one that failed with nothing ready. */
  status(): CodexInstall {
    if (!this.supported) return { state: 'unsupported', reason: WINDOWS_ONLY };
    if (this.installing) return { state: 'installing', percent: this.installing.percent };
    const disk = this.onDisk();
    return disk.state !== 'ready' && this.failure !== null ? { state: 'failed', reason: this.failure } : disk;
  }

  private onDisk(): CodexInstall {
    const folder = this.folder();
    if (folder === null) return { state: 'missing' };
    const target = join(folder, this.name());
    const exe = join(target, ...EXE);
    if (markerOf(target) === this.integrity && statOf(exe)?.isFile()) return { state: 'ready', exe };
    const found = otherVersion(folder, this.version);
    return found === null ? { state: 'missing' } : { state: 'wrong_version', found };
  }

  /** The folder as it would be installed into, its links followed. Throws why it can't be. */
  async check(folder: string): Promise<string> {
    if (!this.supported) throw new CodexInstallProblem(WINDOWS_ONLY);
    if (!/^[A-Za-z]:[\\/]/.test(folder)) throw new CodexInstallProblem('Choose a folder on this computer by its full path, such as E:\\Codex.', 400);
    const followed = await followLinks(folder);
    if ('not' in followed) {
      throw new CodexInstallProblem(followed.not === 'another-computer' ? 'That folder leads to another computer. Choose one on this computer.' : "That folder can't be looked into. Choose another.", 400);
    }
    const real = followed.path;
    if (real === parse(real).root) throw new CodexInstallProblem('Choose a folder, not a whole drive.', 400);
    const target = join(real, this.name());
    if (await this.holdsOwnFiles(target)) throw new CodexInstallProblem("OtherBench's own files are in there. Choose another folder.", 400);
    if (statOf(target) && markerOf(target) !== this.integrity) throw new CodexInstallProblem(NOT_OURS(target));
    return real;
  }

  install(folder: string): Promise<void> {
    if (this.busy()) return Promise.reject(new CodexInstallProblem('Codex is already being installed or removed.'));
    const job = { percent: 0, abort: new AbortController() };
    // Taken before anything is awaited, so that a second call is refused.
    this.installing = job;
    const done = this.run(folder, job).finally(() => (this.installing = null));
    this.running = done.catch(() => undefined);
    return done;
  }

  private async run(folder: string, job: { percent: number; abort: AbortController }): Promise<void> {
    const real = await this.check(folder);
    this.failure = null;
    try {
      await this.fetchInto(real, job);
      // Nothing is awaited between this and the write: once stopped, the store may be closed.
      job.abort.signal.throwIfAborted();
      this.deps.settings.setValue(FOLDER_KEY, real);
    } catch (err) {
      const said = job.abort.signal.aborted ? (job.abort.signal.reason as unknown) : err;
      this.failure = said instanceof CodexInstallProblem ? said.message : `Codex couldn't be installed: ${said instanceof Error ? said.message : String(said)}`;
      throw new CodexInstallProblem(this.failure, 502);
    }
  }

  /** Gives up an install that is running (OtherBench is closing). */
  stop(): void {
    this.installing?.abort.abort(new CodexInstallProblem('The install was stopped.'));
  }

  /** Resolves once no install is running and what it worked in is deleted. */
  settled(): Promise<void> {
    return this.running;
  }

  /** Removes `<folder>\codex-<version>` when this installer made it, and nothing beside it. */
  async remove(): Promise<void> {
    if (this.busy()) throw new CodexInstallProblem('Codex is being installed or removed. Wait for that to finish.');
    this.removing = true;
    try {
      this.failure = null;
      const folder = this.folder();
      if (folder === null) return;
      const followed = await followLinks(folder);
      if ('not' in followed) throw new CodexInstallProblem(`${folder} no longer leads somewhere on this computer, so nothing was removed.`);
      const target = join(followed.path, this.name());
      if (!statOf(target)) return;
      if (markerOf(target) !== this.integrity || (await this.holdsOwnFiles(target))) throw new CodexInstallProblem(NOT_OURS(target));
      try {
        // The marker goes last: a removal cut short (Codex still running) can be asked for again. `rm` never follows a link.
        for (const name of await readdir(target)) if (name !== MARKER) await rm(join(target, name), { recursive: true, force: true });
        await rm(target, { recursive: true, force: true });
      } catch (err) {
        throw new CodexInstallProblem(`Codex couldn't all be removed. Is it still running? (${err instanceof Error ? err.message : String(err)})`);
      }
    } finally {
      this.removing = false;
    }
  }

  private name(): string {
    return `codex-${this.version}`;
  }

  private async holdsOwnFiles(target: string): Promise<boolean> {
    const own = await followLinks(this.deps.dataDir);
    const dir = 'path' in own ? own.path : this.deps.dataDir;
    return isWithin(target, dir) || target.toLowerCase() === dir.toLowerCase();
  }

  private async fetchInto(folder: string, job: { percent: number; abort: AbortController }): Promise<void> {
    await mkdir(folder, { recursive: true });
    await sweep(folder);
    const target = join(folder, this.name());
    // Ours (check() saw to that) and whole: nothing to fetch.
    if (markerOf(target) === this.integrity && statOf(join(target, ...EXE))?.isFile()) return;
    const id = randomUUID();
    const archive = `.codex-download-${id}.tgz`;
    const unpacked = `.codex-unpack-${id}`;
    try {
      await this.download(join(folder, archive), job);
      await unpack(folder, archive, unpacked, job.abort.signal);
      const made = join(folder, unpacked, 'package');
      if (!statOf(join(made, ...EXE))?.isFile()) throw new CodexInstallProblem(`The download has no ${EXE.join('\\')} in it, so nothing was installed.`);
      await writeFile(join(made, MARKER), JSON.stringify({ version: this.version, integrity: this.integrity }));
      job.abort.signal.throwIfAborted();
      // An earlier install of ours that lost its program.
      if (statOf(target)) {
        if (markerOf(target) !== this.integrity) throw new CodexInstallProblem(NOT_OURS(target));
        await rm(target, { recursive: true, force: true });
      }
      await renameWhenFree(made, target, job.abort.signal);
    } finally {
      for (const name of [archive, unpacked]) {
        await rm(join(folder, name), { recursive: true, force: true, maxRetries: 5 }).catch((err: unknown) => console.error(`[otherbench-server] could not delete ${join(folder, name)}:`, err));
      }
    }
  }

  /** To disk as it arrives, hashed on the way; only a whole file with the pinned hash gets past. */
  private async download(to: string, job: { percent: number; abort: AbortController }): Promise<void> {
    const hash = createHash('sha512');
    const file = await open(to, 'wx');
    const stalled = setTimeout(() => job.abort.abort(new CodexInstallProblem('The download stopped arriving, so it was given up. Try again.')), this.stallMs);
    try {
      const res = await fetch(this.url, { signal: job.abort.signal });
      if (!res.ok || !res.body) throw new CodexInstallProblem(`The download failed: the server answered ${res.status}.`);
      const total = Number(res.headers.get('content-length')) || CODEX.downloadMb * 1_000_000;
      let got = 0;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        stalled.refresh();
        got += chunk.length;
        if (got > MAX_DOWNLOAD_BYTES) throw new CodexInstallProblem('The download is far bigger than Codex, so it was given up.');
        hash.update(chunk);
        await file.writeFile(chunk);
        // 100 is for when it is unpacked too.
        job.percent = Math.min(99, Math.floor((got / total) * 100));
      }
    } catch (err) {
      if (err instanceof CodexInstallProblem || job.abort.signal.aborted) throw err;
      throw new CodexInstallProblem(`The download failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(stalled);
      await file.close();
    }
    // The hash is of what arrived; tar.exe then opens the file again by name. Whoever could swap it in between can
    // write to the user's own folder, and so could as well change the unpacked program afterwards.
    if (`sha512-${hash.digest('base64')}` !== this.integrity) throw new CodexInstallProblem("The download doesn't match the pinned Codex (wrong hash), so nothing was installed.");
  }
}

/**
 * Looks at every entry before any is written. Everything is named relative to `folder`: tar.exe can't
 * take every character of a path in its arguments.
 */
async function unpack(folder: string, archive: string, into: string, signal: AbortSignal): Promise<void> {
  const tar = async (...args: string[]): Promise<string[]> => {
    const running = run(systemProgram('tar.exe'), args, { cwd: folder, signal, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    // A stopped one is reported before it has gone, and what it still holds can't be deleted.
    const gone = new Promise((done) => running.child.once('close', done));
    try {
      return (await running).stdout.split(/\r?\n/).filter(Boolean);
    } finally {
      await gone;
    }
  };
  const refused = (what: string): CodexInstallProblem => new CodexInstallProblem(`The download holds an entry that is not allowed, so nothing was installed: ${what}`);
  for (const name of await tar('-tf', archive)) {
    const parts = name.replace(/\/$/, '').split(/[\\/]/);
    // Windows drops a trailing dot or space, which would turn ".. " into "..".
    if (parts[0] !== 'package' || parts.some((part) => part.includes(':') || /[. ]$/.test(part))) throw refused(name);
  }
  // Files and folders only. tar.exe says " link to " or " -> " after every link it would make; the first letter
  // alone misses a hard link whose header gives a size, which it lists as a file.
  for (const line of await tar('-tvf', archive)) if (!/^[-d]/.test(line) || / link to | -> /.test(line)) throw refused(line);
  await mkdir(join(folder, into));
  await tar('-xf', archive, '-C', into);
}

const statOf = (path: string): Stats | null => {
  try {
    // A link is not followed: it is neither the folder nor the file that was made.
    return lstatSync(path);
  } catch {
    return null;
  }
};

/** The hash an installed folder's marker holds, or null: not a folder of ours. */
function markerOf(dir: string): string | null {
  const marker = join(dir, MARKER);
  if (!statOf(dir)?.isDirectory() || !statOf(marker)?.isFile()) return null;
  try {
    const value: unknown = (JSON.parse(readFileSync(marker, 'utf8')) as { integrity?: unknown } | null)?.integrity;
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/** The version of another install of ours in `folder`, or null. */
function otherVersion(folder: string, version: string): string | null {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return null;
  }
  for (const name of names) {
    const found = /^codex-(\d[\w.-]*)$/.exec(name)?.[1];
    if (found !== undefined && found !== version && markerOf(join(folder, name)) !== null) return found;
  }
  return null;
}

/** Deletes what a killed install left in `folder`. A link by such a name isn't ours and stays. */
async function sweep(folder: string): Promise<void> {
  for (const name of await readdir(folder)) {
    const left = LEFT_OVER.exec(name);
    if (!left) continue;
    const path = join(folder, name);
    const stat = statOf(path);
    if (!(left[1] ? stat?.isFile() : stat?.isDirectory())) continue;
    await rm(path, { recursive: true, force: true }).catch((err: unknown) => console.error(`[otherbench-server] could not delete ${path}:`, err));
  }
}

/** A virus scanner can hold what was only just unpacked. */
export async function renameWhenFree(from: string, to: string, signal: AbortSignal): Promise<void> {
  for (let tries = 0; ; tries++) {
    signal.throwIfAborted();
    try {
      return await rename(from, to);
    } catch (err) {
      if (tries >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
      // Stopping ends the wait; the check above then says why.
      await sleep(500, undefined, { signal }).catch(() => undefined);
    }
  }
}
