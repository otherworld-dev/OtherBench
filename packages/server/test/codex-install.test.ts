import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { CODEX, CodexInstaller, renameWhenFree, type CodexInstallerDeps } from '../src/codex/install.js';
import { unpackTar } from '../src/codex/unpack-tar.js';
import { createContainer } from '../src/container.js';

const EXE = 'package/vendor/x86_64-pc-windows-msvc/bin/codex.exe';

interface Entry {
  name: string;
  data?: string | Buffer;
  /** ustar type: '0' a file, '1' a hard link, '2' a symbolic link, '5' a folder, 'x' and 'g' pax records, 'L' and 'K' GNU long names. */
  type?: string;
  link?: string;
  /** What the size field says, in place of the data's length in octal. */
  size?: string;
  badSum?: boolean;
}

/** Pax extended records: each begins with its own length in bytes, itself included. */
function pax(records: Record<string, string>): string {
  return Object.entries(records)
    .map(([key, value]) => {
      const rest = Buffer.byteLength(` ${key}=${value}\n`);
      let length = rest;
      while (length !== rest + String(length).length) length = rest + String(length).length;
      return `${length} ${key}=${value}\n`;
    })
    .join('');
}

/** A .tgz written header by header, so that it can hold what no honest packer would write. */
/** Writes a header's checksum, over again where it was changed. */
function seal(header: Buffer, off = 0): void {
  header.write('        ', 148);
  const sum = header.subarray(0, 512).reduce((total, byte) => total + byte, 0);
  header.write(`${(sum + off).toString(8).padStart(6, '0')}\0 `, 148);
}

function tar(entries: Entry[]): Buffer {
  const blocks = entries.flatMap(({ name, data = '', type = '0', link = '', size, badSum }) => {
    const body = Buffer.from(data);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(size ?? `${body.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
    header.write('00000000000\0', 136);
    header.write(type, 156);
    header.write(link, 157, 100);
    header.write('ustar\x0000', 257);
    seal(header, badSum ? 1 : 0);
    return [header, body, Buffer.alloc((512 - (body.length % 512)) % 512)];
  });
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}
const tgz = (entries: Entry[]): Buffer => gzipSync(tar(entries));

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
    writeFileSync(join(tmp, 'outside.txt'), 'keep');
    const one = serving([...GOOD, bad]);
    await expect(one.install(folder)).rejects.toThrow(/not allowed/);
    expect(readdirSync(folder)).toEqual([]);
    expect(readFileSync(join(tmp, 'outside.txt'), 'utf8')).toBe('keep');
  });

  it.each<[string, Entry[]]>([
    ['a hard link named by a pax record', [{ name: 'x', type: 'x', data: pax({ linkpath: 'C:/nowhere' }) }, { name: 'package/h', type: '1', link: 'short', data: 'five!' }]],
    ['a pax linkpath on a file', [{ name: 'x', type: 'x', data: pax({ linkpath: 'package/package.json' }) }, { name: 'package/h' }]],
    ['a GNU long link name', [{ name: 'x', type: 'K', data: 'package/package.json' }, { name: 'package/h' }]],
    ['a pax size for another header', [{ name: 'x', type: 'x', data: pax({ size: '1' }) }, { name: 'x', type: 'L', data: 'package/h' }, { name: 'package/h', data: 'x' }]],
    ['a pax size that is not the header’s', [{ name: 'x', type: 'x', data: pax({ size: '0' }) }, { name: 'package/h', data: 'x' }]],
    ['a pax record of a sparse file', [{ name: 'x', type: 'x', data: pax({ 'GNU.sparse.name': '../h' }) }, { name: 'package/h' }]],
    ['a path for every entry that follows', [{ name: 'x', type: 'g', data: pax({ path: 'package/h' }) }, { name: 'package/h' }]],
    ['a pax record with a false length', [{ name: 'x', type: 'x', data: '99 path=package/h\n' }, { name: 'package/h' }]],
    ['a pax path going up', [{ name: 'x', type: 'x', data: pax({ path: 'package/../../outside.txt' }) }, { name: 'package/h' }]],
    ['a long name going up', [{ name: 'x', type: 'L', data: 'package/../../outside.txt\0' }, { name: 'package/h' }]],
    ['a header name going up behind a pax path', [{ name: 'x', type: 'x', data: pax({ path: 'package/h' }) }, { name: '../outside.txt' }]],
    ['a name that is not plain ASCII', [{ name: 'x', type: 'x', data: pax({ path: 'package/\u4e2d.txt' }) }, { name: 'package/h' }]],
    ['a folder that gives a size', [{ name: 'package/d', type: '5', data: 'x' }]],
    ['a file named as a folder that gives a size', [{ name: 'package/d/', data: 'x' }]],
    ['a device', [{ name: 'package/d', type: '3' }]],
    ['a size that is not octal', [{ name: 'package/h', size: '\x80\0\0\0\0\0\0\0\0\0\0\x01' }]],
    ['a header whose checksum is wrong', [{ name: 'package/h', badSum: true }]],
    ['a long name with no entry after it', [{ name: 'x', type: 'L', data: 'package/h' }]],
    ['the same name twice', [{ name: 'package/package.json', data: 'other' }]],
    ['two names that differ in case', [{ name: 'package/Package.JSON', data: 'other' }]],
    ['folders that differ in case', [{ name: 'package/VENDOR/more.txt' }]],
    ['a file where a folder is', [{ name: 'package/vendor' }]],
    ['a device name', [{ name: 'package/NUL' }]],
    ['a device name with an ending', [{ name: 'package/com1.txt' }]],
    ['a character Windows has no name for', [{ name: 'package/a?b' }]],
  ])('an archive that is not plain files and folders is refused: %s', async (_, bad) => {
    writeFileSync(join(tmp, 'outside.txt'), 'keep');
    const one = serving([...GOOD, ...bad]);
    await expect(one.install(folder)).rejects.toThrow(/not allowed/);
    expect(readdirSync(folder)).toEqual([]);
    expect(readFileSync(join(tmp, 'outside.txt'), 'utf8')).toBe('keep');
  });

  it('a hard link that tar’s listing can’t show is refused, and nothing outside is written', async () => {
    const victim = join(tmp, '\u4e2d.txt');
    writeFileSync(victim, 'keep');
    const one = serving([...GOOD, { name: 'x', type: 'x', data: pax({ linkpath: victim.replaceAll('\\', '/') }) }, { name: 'package/h', type: '1', link: 'short', data: 'five!' }]);
    await expect(one.install(folder)).rejects.toThrow(/not allowed/);
    expect(readFileSync(victim, 'utf8')).toBe('keep');
    expect(readdirSync(folder)).toEqual([]);
  });

  /** What tar.exe was made to write through: a hard link to a file outside, named by a pax record it can't list. */
  const linkOut = (victim: string): Entry[] => [{ name: 'x', type: 'x', data: pax({ linkpath: victim.replaceAll('\\', '/') }) }, { name: 'package/h', type: '1', link: 'short', data: 'five!' }];

  it('an archive read as GNU sparse writes nothing outside', async () => {
    const victim = join(tmp, '\u4e2d.txt');
    writeFileSync(victim, 'keep');
    // A sparse header takes one more block than its size, so another reader would find headers inside `pad`.
    const archive = tar([...GOOD, { name: 'package/sparse', data: Buffer.alloc(512) }, { name: 'package/pad', data: tar(linkOut(victim)) }]);
    const at = tar(GOOD).length - 1024;
    const header = archive.subarray(at, at + 512);
    header.write('ustar  \0', 257);
    header.write('00000000000\x0000000001000\0', 386);
    header[482] = 1;
    header.write('00000001000\0', 483);
    seal(header);
    const bytes = gzipSync(archive);
    serve(bytes);
    await expect(installer(bytes).install(folder)).rejects.toThrow(/not allowed/);
    expect(readFileSync(victim, 'utf8')).toBe('keep');
    expect(readdirSync(folder)).toEqual([]);
  });

  it('an archive with a second compressed one hidden in it is read once', async () => {
    const victim = join(tmp, '\u4e2d.txt');
    writeFileSync(victim, 'keep');
    const hidden = tar(linkOut(victim));
    const trailer = Buffer.alloc(8);
    trailer.writeUInt32LE(crc32(hidden), 0);
    trailer.writeUInt32LE(hidden.length, 4);
    const archive = tar([{ name: 'x', type: 'x', data: pax({ mtime: '1' }) }, { name: 'package/blob', data: Buffer.concat([deflateRawSync(hidden), trailer]) }, ...GOOD]);
    // The first header's name is itself a gzip header, whose extra field reaches the blob.
    Buffer.from([0x1f, 0x8b, 8, 4, 0, 0, 0, 0, 0, 0, (1536 - 12) & 0xff, (1536 - 12) >> 8]).copy(archive);
    seal(archive.subarray(0, 512));
    const bytes = gzipSync(archive);
    serve(bytes);
    await installer(bytes).install(folder);
    expect(readFileSync(victim, 'utf8')).toBe('keep');
    // A file like any other.
    expect(existsSync(join(installed(), 'blob'))).toBe(true);
    expect(existsSync(join(installed(), 'h'))).toBe(false);
  });

  it.each<[string, () => Buffer]>([
    ['stops inside an entry', () => gzipSync(tar(GOOD).subarray(0, 700))],
    ['has no end', () => gzipSync(tar(GOOD).subarray(0, -1024))],
    ['goes on after its end', () => gzipSync(Buffer.concat([tar(GOOD), tar([{ name: 'package/more' }])]))],
    ['is not gzip', () => tar(GOOD)],
  ])('an archive that %s is refused', async (_, make) => {
    const bytes = make();
    serve(bytes);
    await expect(installer(bytes).install(folder)).rejects.toThrow(/not allowed/);
    expect(readdirSync(folder)).toEqual([]);
  });

  // npm writes a `size` beside a long `path`, saying what the header says.
  it('takes folders and long names', async () => {
    const long = `package/${'d'.repeat(60)}/${'e'.repeat(60)}`;
    const one = serving([
      { name: 'package/', type: '5' },
      ...GOOD,
      { name: 'x', type: 'g', data: pax({ comment: 'made by a test' }) },
      { name: 'x', type: 'x', data: pax({ path: `${long}/pax.txt`, size: '3', mtime: '1.5' }) },
      { name: 'package/short-pax', data: 'pax' },
      { name: 'x', type: 'L', data: `${long}/gnu.txt\0` },
      { name: 'package/short-gnu', data: 'gnu' },
    ]);
    await one.install(folder);
    const inside = join(installed(), 'd'.repeat(60), 'e'.repeat(60));
    expect(readFileSync(join(inside, 'pax.txt'), 'utf8')).toBe('pax');
    expect(readFileSync(join(inside, 'gnu.txt'), 'utf8')).toBe('gnu');
  });

  it('a refusal found once it is under way is told', async () => {
    const one = installer();
    await expect(one.install('relative')).rejects.toThrow(/full path/);
    expect(one.status()).toEqual({ state: 'failed', reason: expect.stringMatching(/full path/) });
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

describe('unpacking', () => {
  const go = new AbortController().signal;
  let into: string;
  let archive: string;
  const pack = (entries: Entry[], cut?: number): void => {
    into = join(tmp, 'into');
    archive = join(tmp, 'a.tgz');
    mkdirSync(into);
    writeFileSync(archive, gzipSync(tar(entries).subarray(0, cut)));
  };

  it('writes every file byte for byte', async () => {
    // Empty, one block exactly, several chunks' worth, and a name too long for a header.
    const files: [string, Buffer][] = [
      ['empty', Buffer.alloc(0)],
      ['block', randomBytes(512)],
      ['blocks', randomBytes(512 * 1024)],
      ['odd', randomBytes(1_000_001)],
      [`${'d'.repeat(80)}/${'f'.repeat(80)}`, randomBytes(700)],
    ];
    pack(files.flatMap(([name, data]): Entry[] => (name.length > 90 ? [{ name: 'x', type: 'x', data: pax({ path: `package/${name}` }) }, { name: 'package/short', data }] : [{ name: `package/${name}`, data }])));
    await unpackTar(archive, into, go);
    for (const [name, data] of files) expect(readFileSync(join(into, 'package', name)).equals(data), name).toBe(true);
  });

  it('takes a folder listed after what is in it, but only once', async () => {
    pack([{ name: 'package/d/a' }, { name: 'package/d/', type: '5' }]);
    await unpackTar(archive, into, go);
    rmSync(into, { recursive: true });
    pack([{ name: 'package/d/', type: '5' }, { name: 'package/d', type: '5' }]);
    await expect(unpackTar(archive, into, go)).rejects.toThrow(/two entries/);
  });

  it('writes nothing over what is there', async () => {
    pack([{ name: 'package/a', data: 'new' }]);
    mkdirSync(join(into, 'package'));
    writeFileSync(join(into, 'package', 'a'), 'keep');
    await expect(unpackTar(archive, into, go)).rejects.toThrow(/two entries/);
    expect(readFileSync(join(into, 'package', 'a'), 'utf8')).toBe('keep');
  });

  it('refuses a body cut short', async () => {
    pack([{ name: 'package/a', data: randomBytes(4096) }], 512 + 1000);
    await expect(unpackTar(archive, into, go)).rejects.toThrow(/before its end/);
  });

  it('stops halfway through a file', async () => {
    const size = 4 * 1024 * 1024;
    pack([{ name: 'package/big', data: randomBytes(size) }]);
    const abort = new AbortController();
    let reads = 0;
    const check = abort.signal.throwIfAborted.bind(abort.signal);
    vi.spyOn(abort.signal, 'throwIfAborted').mockImplementation(() => {
      if (++reads === 5) abort.abort(new Error('enough'));
      check();
    });
    await expect(unpackTar(archive, into, abort.signal)).rejects.toThrow('enough');
    const written = statSync(join(into, 'package', 'big')).size;
    expect(written).toBeGreaterThan(0);
    expect(written).toBeLessThan(size);
    // Nothing still holds either file.
    rmSync(into, { recursive: true });
    rmSync(archive);
  });

  it.each<[string, { bytes: number; entries: number }]>([
    ['bytes', { bytes: 4000, entries: 10 }],
    ['entries', { bytes: 1_000_000, entries: 2 }],
  ])('stops at the limit on %s', async (_, limits) => {
    pack([{ name: 'package/a', data: randomBytes(2000) }, { name: 'package/b', data: randomBytes(2000) }, { name: 'package/c' }]);
    await expect(unpackTar(archive, into, go, limits)).rejects.toThrow(/far more/);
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
      expect(await call(app, 'GET')).toMatchObject({ status: 200, json: { version: '0.180.0', downloadMb: 173, unpackedMb: 492, licence: 'Apache-2.0', folder: null, triedFolder: null, canChange: true, install: { state: 'missing' } } });
      expect(await call(app, 'POST', { folder: 'relative' })).toMatchObject({ status: 400 });
      expect(await call(app, 'POST', { folder })).toMatchObject({ status: 202 });
      await expect.poll(() => one.status().state).toBe('ready');
      expect(await call(app, 'GET')).toMatchObject({ json: { folder, triedFolder: null, install: { state: 'ready' } } });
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
      expect(await call(app, 'GET')).toMatchObject({ json: { folder: null, triedFolder: folder, lastFailure: expect.stringMatching(/404/), install: { state: 'failed' } } });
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
