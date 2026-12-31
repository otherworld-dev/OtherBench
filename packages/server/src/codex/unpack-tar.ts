/**
 * Unpacks Codex's .tgz. It is the only reader of the archive: tar.exe read some archives another way than any
 * check made before it, and wrote outside the folder. So this takes plain files and folders and nothing else,
 * each written under `into`, a new empty folder of the caller's.
 */
import { createReadStream } from 'node:fs';
import { mkdir, open } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';

const BLOCK = 512;
/** A long name or a set of pax records is far under this. */
const MAX_NAMES = 64 * 1024;
/** Twice what the pinned Codex unpacks to, and far more entries than it has. */
const LIMITS = { bytes: 1024 * 1024 * 1024, entries: 10_000 };
/** Names Windows keeps for devices, whatever follows a dot. */
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$) *(\.|$)/i;
/**
 * Pax records that only describe an entry. Of the rest, `path` names one and `size` may repeat what its header
 * says (npm writes both for a long name); anything else (linkpath, sparse files) is refused.
 */
const HARMLESS = new Set(['mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname', 'comment', 'SCHILY.dev', 'SCHILY.ino', 'SCHILY.nlink']);

/** What is wrong with the archive, in words. Anything else thrown is trouble writing, or the signal's reason. */
export class Refused extends Error {}

/**
 * Throws at the first thing it won't take, leaving what it had written for the caller to delete. Never holds more
 * of the archive in memory than a chunk and one header's names.
 */
export async function unpackTar(archive: string, into: string, signal: AbortSignal, limits = LIMITS): Promise<void> {
  const root = resolve(into);
  const source = createReadStream(archive);
  // An error on either stream ends the reading below with it.
  const stream = pipeline(source, createGunzip({ chunkSize: 256 * 1024 }), () => {});
  const chunks = (stream as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  let held: Buffer = Buffer.alloc(0);
  let unpacked = 0;
  const more = async (): Promise<Buffer | null> => {
    signal.throwIfAborted();
    const next = await chunks.next().catch((err: unknown) => {
      throw new Refused(`it can't be read (${err instanceof Error ? err.message : String(err)})`);
    });
    if (next.done) return null;
    unpacked += next.value.length;
    if (unpacked > limits.bytes) throw new Refused('it unpacks to far more than Codex does');
    return next.value;
  };
  const take = async (length: number): Promise<Buffer> => {
    while (held.length < length) {
      const chunk = await more();
      if (!chunk) throw new Refused('it stops before its end');
      held = Buffer.concat([held, chunk]);
    }
    const taken = held.subarray(0, length);
    held = held.subarray(length);
    return taken;
  };
  /** Passes `length` bytes on, a chunk at a time. */
  const pass = async (length: number, to: (part: Buffer) => Promise<void> = async () => {}): Promise<void> => {
    while (length > 0) {
      if (held.length === 0) {
        const chunk = await more();
        if (!chunk) throw new Refused('it stops before its end');
        held = chunk;
      }
      const part = held.subarray(0, length);
      held = held.subarray(part.length);
      length -= part.length;
      await to(part);
    }
  };

  /** Each path made so far, by its name without case, as Windows sees it. */
  const made = new Map<string, { as: string; folder: boolean; listed: boolean }>();
  /** The path `parts` name under `root`, noting each step; throws where an earlier entry had it otherwise. */
  const claim = (parts: string[], folder: boolean): string => {
    for (let depth = 1; depth <= parts.length; depth++) {
      const as = parts.slice(0, depth).join('/');
      const last = depth === parts.length;
      const isFolder = !last || folder;
      const before = made.get(as.toLowerCase());
      if (before && (before.as !== as || !before.folder || !isFolder || (last && before.listed))) throw new Refused(`two entries for one name: ${JSON.stringify(parts.join('/'))}`);
      made.set(as.toLowerCase(), { as, folder: isFolder, listed: last || (before?.listed ?? false) });
    }
    const target = join(root, ...parts);
    if (!target.startsWith(root + sep)) throw new Refused(`a name that leads outside: ${JSON.stringify(parts.join('/'))}`);
    return target;
  };

  const write = async (target: string, size: number): Promise<void> => {
    await mkdir(dirname(target), { recursive: true });
    // Never over something that is there.
    const file = await open(target, 'wx').catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      throw new Refused(`two entries for one file: ${JSON.stringify(target.slice(root.length + 1))}`);
    });
    try {
      await pass(size, (part) => file.writeFile(part));
    } finally {
      await file.close();
    }
  };

  try {
    let entries = 0;
    /** What a pax `path` or a GNU long name calls the next entry. */
    let longName: string | null = null;
    /** A pax `size`, which the next entry's header must agree with. */
    let paxSize: string | null = null;
    for (;;) {
      const header = await take(BLOCK);
      if (header.every((byte) => byte === 0)) break;
      if (++entries > limits.entries) throw new Refused('it has far more entries than Codex does');
      const { type, size, name } = readHeader(header);
      const padding = (BLOCK - (size % BLOCK)) % BLOCK;
      if (type === 'x' || type === 'g' || type === 'L') {
        if (size > MAX_NAMES) throw new Refused('a name or a pax record is too long');
        if (paxSize !== null) throw new Refused('a pax size that is not an entry\u2019s own');
        const data = await take(size);
        const said = type === 'L' ? { path: untilNul(data), size: null } : paxRecords(data);
        const named = said.path;
        await pass(padding);
        // A global one would speak for every entry after it, or none, depending on who reads it.
        if (type === 'g' && (named !== null || said.size !== null)) throw new Refused('a global pax path or size');
        paxSize = said.size;
        if (named === null) continue;
        if (longName !== null) throw new Refused('one entry is named twice');
        longName = named;
        continue;
      }
      if (type !== '0' && type !== '\0' && type !== '5') throw new Refused(`an entry of type ${JSON.stringify(type)}: ${JSON.stringify(longName ?? name)}`);
      if (paxSize !== null && paxSize !== String(size)) throw new Refused('a pax size unlike the header\u2019s');
      paxSize = null;
      // The header's own name is checked too: it is what is used should the long one be passed over.
      if (longName !== null) checkName(name);
      const called = longName ?? name;
      checkName(called);
      if (!/^package([\\/]|$)/.test(called)) throw new Refused(`an entry that is not under package/: ${JSON.stringify(called)}`);
      const folder = type === '5' || /[\\/]$/.test(called) || /[\\/]$/.test(name);
      if (folder && size > 0) throw new Refused(`a folder with data: ${JSON.stringify(called)}`);
      longName = null;
      const target = claim(called.split(/[\\/]/).filter(Boolean), folder);
      if (folder) await mkdir(target, { recursive: true });
      else await write(target, size);
      await pass(padding);
    }
    if (longName !== null || paxSize !== null) throw new Refused('a name or a size with no entry after it');
    // Nothing is left unread that the hash vouched for.
    for (let rest: Buffer | null = held; rest; rest = await more()) {
      if (rest.some((byte) => byte !== 0)) throw new Refused('there is more after its end');
    }
  } finally {
    stream.destroy();
    source.destroy();
    // So that the caller can delete the archive.
    // Not `once`, which would throw the stream's error over the one already on its way.
    if (!source.closed) await new Promise<void>((done) => source.once('close', () => done()));
  }
}

function readHeader(header: Buffer): { type: string; size: number; name: string } {
  const magic = header.toString('latin1', 257, 265);
  const posix = magic === 'ustar\x0000';
  if (!posix && magic !== 'ustar  \0') throw new Refused('a header that is not ustar');
  // GNU's own way of storing a file with holes: the data isn't the file.
  if (!posix && header.subarray(386, 496).some((byte) => byte !== 0)) throw new Refused('a sparse file');
  const sum = header.reduce((total, byte, at) => total + (at >= 148 && at < 156 ? 32 : byte), 0);
  if (octal(header, 148, 156) !== sum) throw new Refused('a header with a wrong checksum');
  const name = untilNul(header.subarray(0, 100));
  // GNU headers keep other things where POSIX ones keep the start of a long name.
  const prefix = posix ? untilNul(header.subarray(345, 500)) : '';
  return { type: header.toString('latin1', 156, 157), size: octal(header, 124, 136), name: prefix ? `${prefix}/${name}` : name };
}

/** Octal digits only: not the base-256 form, and nothing that two readers could make two numbers of. */
function octal(header: Buffer, from: number, to: number): number {
  const digits = /^ *([0-7]+)[ \0]*$/.exec(header.toString('latin1', from, to))?.[1];
  if (digits === undefined) throw new Refused('a header with a malformed number');
  return parseInt(digits, 8);
}

/** Byte for byte, so that anything but ASCII is still there for `checkName` to see. */
function untilNul(bytes: Buffer): string {
  const end = bytes.indexOf(0);
  return bytes.toString('latin1', 0, end === -1 ? bytes.length : end);
}

/** The `path` and `size` among pax records; throws on any record that isn't harmless or isn't well formed. */
function paxRecords(data: Buffer): { path: string | null; size: string | null } {
  let path: string | null = null;
  let size: string | null = null;
  for (let at = 0; at < data.length; ) {
    const space = data.indexOf(' ', at);
    const digits = space === -1 ? '' : data.toString('latin1', at, space);
    const end = at + Number(digits);
    if (!/^[1-9]\d*$/.test(digits) || end > data.length || end <= space + 1 || data[end - 1] !== 0x0a) throw new Refused('a malformed pax record');
    const record = data.subarray(space + 1, end - 1);
    const equals = record.indexOf('=');
    if (equals < 1) throw new Refused('a malformed pax record');
    const key = record.toString('latin1', 0, equals);
    if (key === 'path') {
      if (path !== null) throw new Refused('one entry is named twice');
      path = record.toString('latin1', equals + 1);
    } else if (key === 'size') {
      if (size !== null) throw new Refused('one entry is sized twice');
      size = record.toString('latin1', equals + 1);
    } else if (!HARMLESS.has(key)) throw new Refused(`a pax record ${JSON.stringify(key)}`);
    at = end;
  }
  return { path, size };
}

/** Plain ASCII, relative, with no way up and no drive or stream. */
function checkName(name: string): void {
  const parts = name.replace(/[\\/]$/, '').split(/[\\/]/);
  // Windows drops a trailing dot or space, which would turn ".. " into "..".
  if (!/^[ -~]+$/.test(name) || parts[0] === '' || parts.some((part) => /[:<>"|?*]/.test(part) || /[. ]$/.test(part) || DEVICE.test(part))) {
    throw new Refused(`a name that is not allowed: ${JSON.stringify(name)}`);
  }
}
