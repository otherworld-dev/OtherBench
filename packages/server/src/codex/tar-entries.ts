/**
 * Reads a .tgz's headers, before anything is unpacked from it, and takes only what plainly is files and folders.
 * tar.exe's listing can't be trusted to show a link: a hard link with a size and a pax name it can't print looks
 * like a file. So this is an allowlist of what the headers may say; whatever tar.exe might read another way than
 * this does is refused.
 */
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';

const BLOCK = 512;
/** A long name or a set of pax records is far under this. */
const MAX_NAMES = 64 * 1024;
/**
 * Pax records that only describe an entry. Of the rest, `path` names one and `size` may repeat what its header
 * says (npm writes both for a long name); anything else (linkpath, sparse files) is refused.
 */
const HARMLESS = new Set(['mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname', 'comment', 'SCHILY.dev', 'SCHILY.ino', 'SCHILY.nlink']);

class Refused extends Error {}

/** Why the archive isn't to be unpacked, or null. Never holds more of it than one header's names. */
export async function tarProblem(archive: string, signal: AbortSignal): Promise<string | null> {
  // An error on either stream ends the loop below with it.
  const stream = pipeline(createReadStream(archive), createGunzip(), () => {});
  const chunks = (stream as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  let held: Buffer = Buffer.alloc(0);
  const more = async (): Promise<Buffer | null> => {
    signal.throwIfAborted();
    const next = await chunks.next();
    return next.done ? null : next.value;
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
  const skip = async (length: number): Promise<void> => {
    while (length > held.length) {
      length -= held.length;
      const chunk = await more();
      if (!chunk) throw new Refused('it stops before its end');
      held = chunk;
    }
    held = held.subarray(length);
  };

  try {
    /** What a pax `path` or a GNU long name calls the next entry. */
    let longName: string | null = null;
    /** A pax `size`, which the next entry's header must agree with. */
    let paxSize: string | null = null;
    for (;;) {
      const header = await take(BLOCK);
      if (header.every((byte) => byte === 0)) break;
      const { type, size, name } = readHeader(header);
      const padding = (BLOCK - (size % BLOCK)) % BLOCK;
      if (type === 'x' || type === 'g' || type === 'L') {
        if (size > MAX_NAMES) throw new Refused('a name or a pax record is too long');
        if (paxSize !== null) throw new Refused('a pax size that is not an entry\u2019s own');
        const data = await take(size);
        const said = type === 'L' ? { path: untilNul(data), size: null } : paxRecords(data);
        const named = said.path;
        await skip(padding);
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
      // tar.exe reads no data for a folder, so a size would have it take the data for headers.
      if (size > 0 && (type === '5' || /[\\/]$/.test(called) || /[\\/]$/.test(name))) throw new Refused(`a folder with data: ${JSON.stringify(called)}`);
      longName = null;
      await skip(size + padding);
    }
    if (longName !== null || paxSize !== null) throw new Refused('a name or a size with no entry after it');
    // Some readers carry on past the first empty block, so nothing may be there.
    for (let rest: Buffer | null = held; rest; rest = await more()) {
      if (rest.some((byte) => byte !== 0)) throw new Refused('there is more after its end');
    }
    return null;
  } catch (err) {
    signal.throwIfAborted();
    if (err instanceof Refused) return err.message;
    return `it can't be read (${err instanceof Error ? err.message : String(err)})`;
  } finally {
    stream.destroy();
  }
}

function readHeader(header: Buffer): { type: string; size: number; name: string } {
  const magic = header.toString('latin1', 257, 265);
  const posix = magic === 'ustar\x0000';
  if (!posix && magic !== 'ustar  \0') throw new Refused('a header that is not ustar');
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
  if (!/^[ -~]+$/.test(name) || parts[0] === '' || parts.some((part) => part.includes(':') || /[. ]$/.test(part))) {
    throw new Refused(`a name that is not allowed: ${JSON.stringify(name)}`);
  }
}
