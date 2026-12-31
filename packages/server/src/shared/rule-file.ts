import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { hasShortNameSegment, secretPathRefusal } from '@otherbench/core/domain/agent-tools.js';
import { containPath } from '@otherbench/core/domain/paths.js';

/** The most read of any one file. The rest is left out, and the cut is said. */
const MAX_FILE_BYTES = 1024 * 1024;

/**
 * A rules file's text (without a byte order mark), its bytes, and whether that is only its first `MAX_FILE_BYTES`;
 * 'absent' when nothing (or a folder) is there; 'refused' when something is,
 * but it is a secret, leads out of `root`, is a second name for a file (a hard
 * link, see core paths.ts), is in OtherBench's own folders (`isClosed`), isn't
 * text, can't be read or no longer fits `budget`, which what is read comes out
 * of. `onlyCheck` opens nothing and gives no text.
 */
export function readRuleFile(root: string, path: string, budget: { left: number } = { left: MAX_FILE_BYTES }, onlyCheck = false, isClosed: (path: string) => boolean = () => false): { text: string; bytes: Buffer; cut: boolean } | 'absent' | 'refused' {
  try {
    lstatSync(join(root, path));
  } catch {
    return 'absent';
  }
  let fd: number | null = null;
  try {
    const resolved = containPath(root, path);
    // Judged on the name as written and on what it leads to.
    if (secretPathRefusal(path, { root: containPath(root, '.'), path: resolved }) !== null || hasShortNameSegment(path) || isClosed(resolved)) return 'refused';
    const before = statSync(resolved, { bigint: true });
    if (before.isDirectory()) return 'absent';
    // Not a pipe or a device, which could hold the server up.
    if (!before.isFile()) return 'refused';
    if (onlyCheck) return { text: '', bytes: Buffer.alloc(0), cut: false };
    fd = openSync(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    // The file opened is the one that was checked, and the path still leads to it.
    if (opened.nlink > 1n || opened.dev !== before.dev || opened.ino !== before.ino || containPath(root, path) !== resolved) return 'refused';
    const wanted = Math.min(Number(opened.size), MAX_FILE_BYTES);
    if (wanted > budget.left) {
      budget.left = 0;
      return 'refused';
    }
    budget.left -= wanted;
    const bytes = Buffer.alloc(wanted);
    let length = 0;
    for (let n = -1; length < bytes.length && n !== 0; length += n) n = readSync(fd, bytes, length, bytes.length - length, length);
    const read = bytes.subarray(0, length);
    if (read.includes(0)) return 'refused';
    // Fatal: bytes that aren't UTF-8 throw. A file read in part may end in the middle of a character.
    const cut = opened.size > BigInt(length);
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(read, { stream: cut }), bytes: read, cut };
  } catch {
    return 'refused';
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
