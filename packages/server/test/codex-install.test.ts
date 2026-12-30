import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { CODEX, CodexInstaller, renameWhenFree, type CodexInstallerDeps } from '../src/codex/install.js';
import { createContainer } from '../src/container.js';

const EXE = 'package/vendor/x86_64-pc-windows-msvc/bin/codex.exe';

interface Entry {
  name: string;
  data?: string;
  /** ustar type: '0' a file, '1' a hard link, '2' a symbolic link. */
  type?: '0' | '1' | '2';
  link?: string;
}

/** A .tgz written header by header, so that it can hold what no honest packer would write. */
function tgz(entries: Entry[]): Buffer {
  const blocks = entries.flatMap(({ name, data = '', type = '0', link = '' }) => {
    const body = Buffer.from(data);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write('00000000000\0', 136);
    header.write('        ', 148);
    header.write(type, 156);
    header.write(link, 157, 100);
    header.write('ustar\x0000', 257);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    return [header, body, Buffer.alloc((512 - (body.length % 512)) % 512)];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

const GOOD: Entry[] = [
  { name: 'package/package.json', data: '{}' },
  { name: EXE, data: 'pretend program' },
  { name: 'package/vendor/x86_64-pc-windows-msvc/codex-path/rg.exe', data: 'rg' },
  { name: 'package/vendor/x86_64-pc-windows-msvc/codex-resources/helper.exe', data: 'helper' },
];

const integrityOf = (bytes: Buffer): string => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

let tmp: string;
let folder: string;
let data: string;
let server: Server;
let url: string;
let respond: (res: ServerResponse) => void;
let values: Map<string, unknown>;

beforeEach(async () => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'otherbench-codex-install-')));
  folder = join(tmp, 'codex folder');
  data = join(tmp, 'data');
  mkdirSync(data);
  values = new Map();
  serve(tgz(GOOD));
  server = createServer((_req, res) => respond(res));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/codex.tgz`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(tmp, { recursive: true, force: true });
});

function serve(bytes: Buffer): void {
  respond = (res) => res.writeHead(200, { 'Content-Length': bytes.length }).end(bytes);
}

function installer(bytes: Buffer = tgz(GOOD), more: Partial<CodexInstallerDeps> = {}): CodexInstaller {
  return new CodexInstaller({
    settings: { getValue: (key) => values.get(key) ?? null, setValue: (key, value) => void values.set(key, value) },
    dataDir: data,
    url,
    integrity: integrityOf(bytes),
    platform: 'win32',
    arch: 'x64',
    ...more,
  });
}

/** The same, serving the archive it expects. */
function serving(entries: Entry[]): CodexInstaller {
  const bytes = tgz(entries);
  serve(bytes);
  return installer(bytes);
}

const installed = (): string => join(folder, `codex-${CODEX.version}`);

describe('the pinned Codex', () => {
  it('is exactly this one', () => {
    expect(CODEX).toEqual({
      version: '0.180.0',
      url: 'https://registry.npmjs.org/@openai/codex/-/codex-0.180.0-win32-x64.tgz',
      integrity: 'sha512-d2lvL89PG2IqUOoF66EeGOUP9swhXcXDrjcEUqf0oEwa6jUWbGGpi6pnZWugr4UsqsHNcPgMlA5JnHINRH6g0Q==',
      downloadMb: 173,
      unpackedMb: 492,
      licence: 'Apache-2.0',
    });
  });
});

describe('installing', () => {
  it('unpacks beside its sibling folders, leaves nothing else, and is ready after a restart', async () => {
    const one = installer();
    expect(one.status()).toEqual({ state: 'missing' });
    await one.install(folder);
    const exe = join(installed(), 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
    expect(one.status()).toEqual({ state: 'ready', exe });
    expect(readFileSync(exe, 'utf8')).toBe('pretend program');
    expect(existsSync(join(installed(), 'vendor', 'x86_64-pc-windows-msvc', 'codex-path', 'rg.exe'))).toBe(true);
    expect(existsSync(join(installed(), 'vendor', 'x86_64-pc-windows-msvc', 'codex-resources', 'helper.exe'))).toBe(true);
    expect(readdirSync(folder)).toEqual([`codex-${CODEX.version}`]);
    expect(installer().status()).toEqual({ state: 'ready', exe });
    expect(installer().folder()).toBe(folder);
  });

  it('a wrong hash leaves nothing behind and is reported', async () => {
    const one = installer(Buffer.from('something else'));
    await expect(one.install(folder)).rejects.toThrow(/hash/);
    expect(one.status()).toEqual({ state: 'failed', reason: expect.stringMatching(/hash/) });
    expect(readdirSync(folder)).toEqual([]);
    expect(one.folder()).toBeNull();
  });

  it('a cut-off download is not used', async () => {
    const bytes = tgz(GOOD);
    respond = (res) => {
      res.writeHead(200, { 'Content-Length': bytes.length });
      res.write(bytes.subarray(0, 40), () => res.destroy());
    };
    const one = installer(bytes);
    await expect(one.install(folder)).rejects.toThrow(/download/i);
    expect(one.status().state).toBe('failed');
    expect(readdirSync(folder)).toEqual([]);
  });

  it('a refused download is reported', async () => {
    respond = (res) => res.writeHead(404).end();
    const one = installer();
    await expect(one.install(folder)).rejects.toThrow(/404/);
    expect(readdirSync(folder)).toEqual([]);
  });

  it('a download that stops arriving is given up', async () => {
    respond = (res) => {
      res.writeHead(200, { 'Content-Length': 100 });
      res.write('some');
    };
    const one = installer(tgz(GOOD), { stallMs: 100 });
    await expect(one.install(folder)).rejects.toThrow(/stopped arriving/);
    expect(readdirSync(folder)).toEqual([]);
  });

  it.each<[string, Entry]>([
    ['a path going up', { name: 'package/../../outside.txt', data: 'x' }],
    ['a path going up with backslashes', { name: 'package\\..\\..\\outside.txt', data: 'x' }],
    ['an absolute path', { name: '/outside.txt', data: 'x' }],
    ['a drive path', { name: 'C:/outside.txt', data: 'x' }],
    ['a path not under package/', { name: 'other/outside.txt', data: 'x' }],
    ['a symbolic link', { name: 'package/link', type: '2', link: '../../outside.txt' }],
    ['a hard link', { name: 'package/link', type: '1', link: 'package/package.json' }],
    // tar.exe lists this one as an ordinary file, yet makes the link.
    ['a hard link that gives a size', { name: 'package/link', type: '1', link: 'package/package.json', data: 'five!' }],
    ['a symbolic link that gives a size', { name: 'package/link', type: '2', link: '../../outside.txt', data: 'five!' }],
  ])('an archive entry outside the folder is refused: %s', async (_, bad) => {
    const one = serving([...GOOD, bad]);
    await expect(one.install(folder)).rejects.toThrow(/not allowed/);
    expect(readdirSync(folder)).toEqual([]);
    expect(existsSync(join(tmp, 'outside.txt'))).toBe(false);
  });

  it('an archive without the program is refused', async () => {
    const one = serving([{ name: 'package/package.json', data: '{}' }]);
    await expect(one.install(folder)).rejects.toThrow(/codex\.exe/);
    expect(readdirSync(folder)).toEqual([]);
  });

  it('a second install while one runs is refused', async () => {
    const bytes = tgz(GOOD);
    let release = (): void => {};
    respond = (res) => {
      res.writeHead(200, { 'Content-Length': bytes.length });
      res.write(bytes.subarray(0, Math.floor(bytes.length / 2)));
      release = () => res.end(bytes.subarray(Math.floor(bytes.length / 2)));
    };
    const one = installer(bytes);
    const first = one.install(folder);
    await expect(one.install(folder)).rejects.toThrow(/already/);
    await expect(one.remove()).rejects.toThrow(/being installed/);
    await expect.poll(() => one.status()).toEqual({ state: 'installing', percent: expect.any(Number) });
    await expect.poll(() => (one.status() as { percent: number }).percent).toBeGreaterThan(0);
    release();
    await first;
    expect(one.status().state).toBe('ready');
  });

  it('can be stopped, leaving nothing behind', async () => {
    respond = (res) => {
      res.writeHead(200, { 'Content-Length': 100 });
      res.write('some');
    };
    const one = installer();
    const running = one.install(folder);
    const refused = expect(running).rejects.toThrow(/stopped/);
    await expect.poll(() => existsSync(folder) && readdirSync(folder).length).toBe(1);
    one.stop();
    await refused;
    expect(readdirSync(folder)).toEqual([]);
  });

  it('a failed install elsewhere leaves the one that is ready, and says what failed', async () => {
    const one = installer();
    await one.install(folder);
    respond = (res) => res.writeHead(404).end();
    await expect(one.install(join(tmp, 'other'))).rejects.toThrow(/404/);
    expect(one.status().state).toBe('ready');
    expect(one.folder()).toBe(folder);
    expect(one.lastFailure()).toMatch(/404/);
    // Asking again clears it.
    await one.install(folder);
    expect(one.lastFailure()).toBeNull();
  });

  /** An answer that starts and never finishes. */
  const hang = (): void => {
    respond = (res) => {
      res.writeHead(200, { 'Content-Length': 100 });
      res.write('some');
    };
  };
  const left = (): string[] => (existsSync(folder) ? readdirSync(folder) : []);

  it('is settled only once a stopped install has cleaned up', async () => {
    hang();
    const one = installer();
    await one.settled();
    const running = one.install(folder).catch(() => 'refused');
    await expect.poll(() => left().length).toBe(1);
    one.stop();
    await one.settled();
    expect(left()).toEqual([]);
    expect(await running).toBe('refused');
  });

  it('closing OtherBench waits for that', async () => {
    hang();
    const container = await createContainer({ dbPath: join(data, 'otherbench.db'), secretsPath: join(data, 'secrets.json') });
    container.codexInstaller = installer(tgz(GOOD), { settings: container.store.settings });
    const running = container.codexInstaller.install(folder).catch(() => 'refused');
    await expect.poll(() => left().length).toBe(1);
    container.close();
    await container.settled?.();
    expect(left()).toEqual([]);
    expect(await running).toBe('refused');
  });

  it('sweeps what an install that was killed left, and nothing else', async () => {
    const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
    mkdirSync(join(folder, `.codex-unpack-${id}`, 'package'), { recursive: true });
    writeFileSync(join(folder, `.codex-download-${id}.tgz`), 'half');
    const keep = ['.codex-download-mine.tgz', '.codex-unpack-notes', `codex-download-${id}.tgz`, `.codex-download-${id}.tgz.bak`];
    for (const name of keep) writeFileSync(join(folder, name), 'keep');
    const outside = join(tmp, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    const link = '.codex-unpack-7c9e6679-7425-40de-944b-e07fc1f90ae7';
    symlinkSync(outside, join(folder, link), 'junction');
    await installer().install(folder);
    expect(readdirSync(folder).sort()).toEqual([...keep, link, `codex-${CODEX.version}`].sort());
    expect(readdirSync(outside)).toEqual(['keep.txt']);
  });

  it('a rename that is being waited for can be given up', async () => {
    // Windows refuses to rename onto a folder with something in it, as it does while a scanner holds the files.
    const from = join(tmp, 'from');
    const to = join(tmp, 'to');
    for (const dir of [from, to]) mkdirSync(dir);
    writeFileSync(join(to, 'here'), '');
    const abort = new AbortController();
    setTimeout(() => abort.abort(new Error('given up')), 100);
    const started = Date.now();
    await expect(renameWhenFree(from, to, abort.signal)).rejects.toThrow('given up');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('does not write over a folder it did not make', async () => {
    mkdirSync(installed(), { recursive: true });
    writeFileSync(join(installed(), 'mine.txt'), 'keep');
    await expect(installer().install(folder)).rejects.toThrow(/didn't make/);
    expect(readdirSync(installed())).toEqual(['mine.txt']);
  });

  it('mends an install of its own that lost the program', async () => {
    const one = installer();
    await one.install(folder);
    rmSync(join(installed(), 'vendor'), { recursive: true });
    expect(one.status()).toEqual({ state: 'missing' });
    await one.install(folder);
    expect(one.status().state).toBe('ready');
  });

  it.each(['relative\\folder', '\\\\server\\share\\codex', '\\\\?\\C:\\codex', '\\codex', 'C:codex', ''])('refuses the folder %j', async (bad) => {
    await expect(installer().install(bad)).rejects.toThrow(/folder/i);
  });

  it('refuses a whole drive, and a folder that OtherBench’s data folder is inside', async () => {
    await expect(installer().install(parse(tmp).root)).rejects.toThrow(/drive/);
    const own = join(folder, `codex-${CODEX.version}`, 'data');
    await expect(installer(tgz(GOOD), { dataDir: own }).install(folder)).rejects.toThrow(/own files/);
  });

  it('refuses a folder that leads to another computer', async () => {
    const link = join(tmp, 'link');
    try {
      symlinkSync('\\\\otherbench-nowhere\\share', link, 'dir');
    } catch {
      return; // Making a directory symlink needs a right this account may not have.
    }
    await expect(installer().install(join(link, 'codex'))).rejects.toThrow(/another computer/);
  });

  it('another version is wrong_version', async () => {
    const one = installer();
    await one.install(folder);
    const older = installer(tgz(GOOD), { version: '0.181.0' });
    expect(older.status()).toEqual({ state: 'wrong_version', found: CODEX.version });
  });

  it('not Windows x64 is unsupported', async () => {
    for (const [platform, arch] of [['linux', 'x64'], ['darwin', 'arm64'], ['win32', 'arm64']] as const) {
      const one = installer(tgz(GOOD), { platform, arch });
      expect(one.status()).toEqual({ state: 'unsupported', reason: expect.stringMatching(/Windows/) });
      await expect(one.install(folder)).rejects.toThrow(/Windows/);
    }
    expect(existsSync(folder)).toBe(false);
  });
});

describe('removing', () => {
  it('remove deletes only the folder it made', async () => {
    const one = installer();
    await one.install(folder);
    mkdirSync(join(folder, 'homes', 'c1'), { recursive: true });
    writeFileSync(join(folder, 'homes', 'c1', 'auth.json'), '{}');
    writeFileSync(join(folder, 'notes.txt'), 'mine');
    const outside = join(tmp, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    symlinkSync(outside, join(installed(), 'vendor', 'junction'), 'junction');
    await one.remove();
    expect(readdirSync(folder).sort()).toEqual(['homes', 'notes.txt']);
    expect(existsSync(join(folder, 'homes', 'c1', 'auth.json'))).toBe(true);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
    expect(one.status()).toEqual({ state: 'missing' });
    await one.remove();
  });

  it.each([
    ['has no marker', () => rmSync(join(installed(), '.otherbench-codex.json'))],
    ['has a marker with another hash', () => writeFileSync(join(installed(), '.otherbench-codex.json'), JSON.stringify({ integrity: 'sha512-other' }))],
  ])('leaves a folder that %s', async (_, spoil) => {
    const one = installer();
    await one.install(folder);
    spoil();
    await expect(one.remove()).rejects.toThrow(/didn't make/);
    expect(existsSync(join(installed(), 'package.json'))).toBe(true);
  });

  it('says it is busy while it removes, and takes no install then', async () => {
    const one = installer();
    await one.install(folder);
    expect(one.busy()).toBeNull();
    const removing = one.remove();
    expect(one.busy()).toBe('removing');
    await expect(one.install(folder)).rejects.toThrow(/already/);
    await removing;
    expect(one.busy()).toBeNull();
  });

  it('does not follow a link standing where its folder was', async () => {
    const one = installer();
    await one.install(folder);
    const elsewhere = join(tmp, 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, '.otherbench-codex.json'), readFileSync(join(installed(), '.otherbench-codex.json')));
    writeFileSync(join(elsewhere, 'keep.txt'), 'keep');
    rmSync(installed(), { recursive: true });
    symlinkSync(elsewhere, installed(), 'junction');
    await expect(one.remove()).rejects.toThrow(/didn't make/);
    expect(existsSync(join(elsewhere, 'keep.txt'))).toBe(true);
  });
});

describe('the routes', () => {
  const DESKTOP = 'http://tauri.localhost';

  async function withApp(run: (app: Hono, one: CodexInstaller) => Promise<void>): Promise<void> {
    const container = await createContainer({ dbPath: join(data, 'otherbench.db'), secretsPath: join(data, 'secrets.json') });
    try {
      // Never the real download.
      const one = installer(tgz(GOOD), { settings: container.store.settings });
      container.codexInstaller = one;
      await run(createApp(container, { corsOrigins: [DESKTOP], token: 'launch-token' }), one);
    } finally {
      container.close();
      await container.settled?.();
    }
  }
  const call = async (app: Hono, method: string, body?: unknown, headers: Record<string, string> = { Origin: DESKTOP }) => {
    const res = await app.request('/api/codex/install', { method, headers: { Authorization: 'Bearer launch-token', 'Content-Type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, any> };
  };

  it('installs, says what it is and removes, from the desktop app’s window', async () => {
    await withApp(async (app, one) => {
      expect(await call(app, 'GET')).toMatchObject({ status: 200, json: { version: '0.180.0', downloadMb: 173, unpackedMb: 492, licence: 'Apache-2.0', folder: null, canChange: true, install: { state: 'missing' } } });
      expect(await call(app, 'POST', { folder: 'relative' })).toMatchObject({ status: 400 });
      expect(await call(app, 'POST', { folder })).toMatchObject({ status: 202 });
      await expect.poll(() => one.status().state).toBe('ready');
      expect(await call(app, 'GET')).toMatchObject({ json: { folder, install: { state: 'ready' } } });
      expect(await call(app, 'DELETE')).toMatchObject({ status: 200, json: { install: { state: 'missing' } } });
    });
  });

  it('takes no install while busy, and tells what failed last', async () => {
    await withApp(async (app, one) => {
      const busy = vi.spyOn(one, 'busy').mockReturnValue('removing');
      expect(await call(app, 'POST', { folder })).toMatchObject({ status: 409, json: { error: expect.stringMatching(/removed/) } });
      busy.mockRestore();
      expect(one.status()).toEqual({ state: 'missing' });
      respond = (res) => res.writeHead(404).end();
      await call(app, 'POST', { folder });
      await one.settled();
      expect(await call(app, 'GET')).toMatchObject({ json: { lastFailure: expect.stringMatching(/404/), install: { state: 'failed' } } });
    });
  });

  it('changes nothing for a browser tab, a program here or a model', async () => {
    await withApp(async (app, one) => {
      for (const headers of [{}, { Origin: 'http://127.0.0.1:4747' }] as Record<string, string>[]) {
        for (const method of ['POST', 'DELETE']) {
          expect(await call(app, method, { folder }, headers)).toMatchObject({ status: 403 });
        }
      }
      expect(await call(app, 'GET', undefined, {})).toMatchObject({ status: 200, json: { canChange: false } });
      expect(one.status()).toEqual({ state: 'missing' });
    });
  });
});
