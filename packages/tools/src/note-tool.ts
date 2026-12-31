import { constants, lstatSync } from 'node:fs';
import { unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { isProtectedAgentPath } from '@otherbench/core/domain/agent-tools.js';
import { cardLine } from '@otherbench/core/domain/card-text.js';
import { containPath } from '@otherbench/core/domain/paths.js';
import { ownFolderRefusal } from '@otherbench/core/domain/own-folders.js';
import { NOTES_INDEX_LIMIT, tidyNotesIndex } from '@otherbench/core/domain/project-rules.js';
import type { ToolContext, ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import { ArgsError, BinaryFileError, closedCheck, FileTooLargeError, MAX_READ_BYTES, openVerified, requireString, runTool, SecretFileError, ToctouGuardError } from './fs-tools.js';

export const SAVE_NOTE = 'save_note';

const INDEX = 'MEMORY.md';
const MAX_NAME = 120;
const MAX_TITLE = 120;
const MAX_SUMMARY = 300;

/**
 * A note's file name: letters, digits, `-`, `_` and `.`, ending in `.md`. By
 * what may be there rather than what may not, so a separator, a drive, a
 * stream (`:`), a short name (`~`), a space, a hidden character or anything
 * that would end its Markdown link early is refused without being listed.
 */
const NOTE_NAME = /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.-]*\.md$/u;
/** Names Windows opens as a device, whatever comes after the first dot. */
const DEVICE_NAME = /^(con|prn|aux|nul|com\p{N}|lpt\p{N})(\.|$)/iu;

interface Note {
  file: string;
  content: string;
  summary: string;
}

/** The call's arguments, checked; the summary as one clean line. Throws `ArgsError`. */
function noteOf(args: unknown): Note {
  const file = requireString(args, 'file');
  const content = requireString(args, 'content');
  const summary = cardLine(requireString(args, 'summary'), MAX_SUMMARY);
  // Not the index itself, nor a name an AI reads as its setup wherever it finds it.
  if (file.length > MAX_NAME || !NOTE_NAME.test(file) || DEVICE_NAME.test(file) || file.toLowerCase() === INDEX.toLowerCase() || isProtectedAgentPath(file)) {
    throw new ArgsError(`${JSON.stringify(file.slice(0, MAX_NAME))} can't be a note's name. Use a plain name of letters, digits, "-" and "_" ending in .md, such as build-steps.md, and not ${INDEX} or a file that sets up an AI, such as CLAUDE.md or AGENTS.md.`);
  }
  if (content.trim() === '') throw new ArgsError('"content" must not be empty.');
  if (Buffer.byteLength(content, 'utf8') > MAX_READ_BYTES) throw new ArgsError('"content" is longer than 1 MB.');
  if (summary === '') throw new ArgsError('"summary" must say in one line what the note holds.');
  return { file, content, summary };
}

/**
 * Saves one note in the project's notes folder (`ToolContext.notesRoot`) and
 * its line in the folder's index. The folder is the turn's, never the model's
 * word, and may be read-only to every other tool. Both files are opened
 * (the verified open the file tools use) before either is written, and a
 * write that fails puts both back.
 */
export const noteTool: ToolSpec = {
  name: SAVE_NOTE,
  description:
    `Saves a note about this project for later chats: writes the file in the project's notes folder and its line in the index there (${INDEX}). ` +
    'For what a later chat would need and could not find out from the files: a decision and why, a trap, how the user wants things done. Never passwords, keys or other secrets. ' +
    'A note with that name is replaced whole, so read it first and keep what still holds.',
  parameters: {
    type: 'object',
    properties: {
      file: { type: 'string', description: 'The note\'s file name, such as build-steps.md: letters, digits, "-" and "_", with no folder.' },
      content: { type: 'string', description: 'The whole note in Markdown, starting with a "# Title" line.' },
      summary: { type: 'string', description: 'One line for the index, saying what the note holds and when it matters.' },
    },
    required: ['file', 'content', 'summary'],
  },
  risk: 'mutate',
  source: 'note',
  // Checked before the card, so nobody is asked about a call that can't run.
  // `title` and `replaces` are for the card, worked out here: any the model sent are dropped.
  async describeCall(args: unknown, ctx: ToolContext) {
    try {
      const note = noteOf(args);
      return { args: { ...note, title: titleOf(note), replaces: isThere(ctx.notesRoot, note.file) }, risk: 'mutate' as const };
    } catch (err) {
      if (err instanceof ArgsError) return { refuse: err.message };
      throw err;
    }
  },
  async execute(args: unknown, ctx: ToolContext): Promise<unknown> {
    return runTool(async () => {
      const note = noteOf(args);
      const home = ctx.notesRoot;
      if (home === undefined) throw new ArgsError('This chat has no project notes folder.');
      const why = closedCheck(ctx)(home);
      if (why !== null) throw new SecretFileError(ownFolderRefusal(home, why));
      // The card said Save (`describeCall`): what appeared since may not go without a card that says Replace.
      const isNew = (args as { replaces?: unknown }).replaces === false;
      return oneAtATime(home, () => saveNote(home, note, isNew));
    });
  },
};

/** Whether the notes folder has something by that name. Anything but a plain "no such file" counts as yes. */
function isThere(home: string | undefined, file: string): boolean {
  if (home === undefined) return false;
  try {
    lstatSync(join(home, file));
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/** The last save asked for in each folder, so the next one waits for it: two at once would each write the index without the other's line. */
const queues = new Map<string, Promise<unknown>>();

async function oneAtATime<T>(home: string, run: () => Promise<T>): Promise<T> {
  const key = home.toLowerCase();
  const mine = (queues.get(key) ?? Promise.resolve()).then(run);
  const settled = mine.catch(() => undefined);
  queues.set(key, settled);
  try {
    return await mine;
  } finally {
    if (queues.get(key) === settled) queues.delete(key);
  }
}

interface OpenFile {
  handle: FileHandle;
  path: string;
  existed: boolean;
  dev: bigint;
  ino: bigint;
}

async function saveNote(home: string, note: Note, isNew: boolean): Promise<unknown> {
  checkHome(home);
  const index = await openIn(home, INDEX);
  let saved = false;
  try {
    const oldIndex = await readWhole(index);
    if (oldIndex.includes(0)) throw new BinaryFileError(`${INDEX} looks like a binary file, so the note was not saved.`);
    const newIndex = withIndexLine(oldIndex, note.file, indexLine(note));
    const target = await openIn(home, note.file);
    try {
      // Two names for one file would have been refused as a hard link or a link; this is that check on the files themselves.
      if (target.dev === index.dev && target.ino === index.ino) throw new ToctouGuardError(note.file);
      if (isNew && target.existed) throw new ArgsError(`${note.file} was made while this save was being approved, so nothing was written. Read it, keep what still holds, and call ${SAVE_NOTE} again to replace it.`);
      const oldNote = await readWhole(target);
      checkHome(home);
      try {
        await writeWhole(target, Buffer.from(note.content, 'utf8'));
        await writeWhole(index, newIndex);
      } catch (err) {
        await writeWhole(target, oldNote).catch(() => {});
        await writeWhole(index, oldIndex).catch(() => {});
        throw err;
      }
      saved = true;
      const result = { path: target.path, index: index.path, replaced: target.existed };
      if (tidyNotesIndex(newIndex.toString('utf8')).length <= NOTES_INDEX_LIMIT) return result;
      return { ...result, warning: `Saved, but ${INDEX} is longer than ${NOTES_INDEX_LIMIT.toLocaleString('en-GB')} characters, so later chats won't see the end of it. Tell the user it needs shortening.` };
    } finally {
      await closeFile(target, saved);
    }
  } finally {
    await closeFile(index, saved);
  }
}

/** The folder is still the one the turn was given: a link put in its place since would lead the write somewhere else. */
function checkHome(home: string): void {
  if (containPath(home, '.') !== home) throw new ToctouGuardError(home);
}

/** Opens (or makes) a file directly in the notes folder, through the verified open. A link is refused, even to another note. */
async function openIn(home: string, name: string): Promise<OpenFile> {
  const { handle, resolved, existed } = await openVerified(home, name, constants.O_RDWR | constants.O_CREAT);
  const path = join(home, name);
  try {
    if (resolved !== path) throw new ArgsError(`${name} in the notes folder is a link, so it was not changed.`);
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new ArgsError(`${name} in the notes folder isn't a file.`);
    return { handle, path, existed, dev: stat.dev, ino: stat.ino };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

/** Closes a file, and when nothing was saved takes away one this call made. */
async function closeFile(file: OpenFile, saved: boolean): Promise<void> {
  await file.handle.close().catch(() => {});
  if (saved || file.existed) return;
  try {
    const now = lstatSync(file.path, { bigint: true });
    if (now.dev === file.dev && now.ino === file.ino) await unlink(file.path);
  } catch {
    // Gone already.
  }
}

async function readWhole(file: OpenFile): Promise<Buffer> {
  const { size } = await file.handle.stat();
  if (size > MAX_READ_BYTES) throw new FileTooLargeError(`"${file.path}" is larger than 1 MB, so the note was not saved.`);
  const bytes = Buffer.alloc(size);
  let length = 0;
  for (let n = -1; length < size && n !== 0; length += n) n = (await file.handle.read(bytes, length, size - length, length)).bytesRead;
  return bytes.subarray(0, length);
}

async function writeWhole(file: OpenFile, bytes: Buffer): Promise<void> {
  for (let done = 0; done < bytes.length; ) done += (await file.handle.write(bytes, done, bytes.length - done, done)).bytesWritten;
  // Shrunk last, as write_file does.
  await file.handle.truncate(bytes.length);
}

/**
 * The note's line for the index. The title can't end the link early, and the
 * summary holds no link of its own: a line with a second link is never
 * replaced (`isLineOf`), so each save would add another.
 */
function indexLine(note: Note): string {
  return `- [${titleOf(note).replace(/[\\[\]<]/g, '\\$&')}](${note.file}) — ${note.summary.replaceAll('](', ']\\(')}`;
}

/** The note's title for its index line: its first heading, else its front matter's name, else its file name. */
function titleOf(note: Note): string {
  const lines = note.content.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const end = lines[0]?.trimEnd() === '---' ? lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---') : -1;
  const heading = lines.slice(end + 1).find((l) => /^ {0,3}#{1,6}\s+\S/.test(l));
  const name = lines.slice(0, end + 1).find((l) => l.startsWith('name:'));
  const plain = (text: string | undefined): string => cardLine((text ?? '').replace(/`/g, ''), MAX_TITLE);
  return plain(heading?.trim().replace(/^#+/, '').replace(/\s#+$/, '')) || plain(name?.slice('name:'.length).trim().replace(/^(["'])(.*)\1$/, '$2')) || note.file.slice(0, -'.md'.length);
}

/**
 * The index with `line` in place of the first line that is `file`'s, or
 * added at the end. Every other line keeps its exact bytes: the text is
 * handled one byte to a character, and only a copy of a line is decoded.
 */
function withIndexLine(index: Buffer, file: string, line: string): Buffer {
  const lines: string[] = index.toString('latin1').match(/[^\r\n]*(?:\r\n|\n|\r)|[^\r\n]+$/g) ?? [];
  const bytes = Buffer.from(line, 'utf8').toString('latin1');
  const ending = (l: string): string => /[\r\n]*$/.exec(l)![0];
  const at = lines.findIndex((l) => isLineOf(Buffer.from(l, 'latin1').toString('utf8'), file));
  if (at !== -1) {
    const old = lines[at]!;
    lines[at] = `${old.startsWith(BOM) ? BOM : ''}${bytes}${ending(old)}`;
  } else {
    const eol = lines.map(ending).find((e) => e !== '') ?? '\n';
    const last = lines[lines.length - 1];
    // A file that is only a byte-order mark has no line to end.
    if (last !== undefined && last !== BOM && ending(last) === '') lines.push(eol);
    lines.push(bytes, eol);
  }
  return Buffer.from(lines.join(''), 'latin1');
}

/**
 * Whether an index line is `file`'s own: a list item that starts with a link
 * to it and links to no other file. Another note's line may mention this one,
 * and must be kept. The title is walked a character at a time, once: it may
 * hold escaped characters and balanced brackets, but no link.
 */
function isLineOf(line: string, file: string): boolean {
  const start = /^\uFEFF?\s*[-*+]\s+\[/.exec(line)?.[0].length;
  if (start === undefined) return false;
  let at = start;
  for (let depth = 1; depth > 0; at++) {
    if (at >= line.length) return false;
    const ch = line[at];
    if (ch === '\\') at++;
    else if (ch === '[') depth++;
    else if (ch === ']' && --depth > 0 && line[at + 1] === '(') return false;
  }
  const link = /^\((?:\.\/)?([^()\s]+)\)/.exec(line.slice(at));
  if (!link || !sameName(link[1]!, file)) return false;
  for (const other of line.slice(at + link[0].length).matchAll(/\\.|\]\((?:\.\/)?([^()\s]*)/g)) {
    if (other[1] !== undefined && !sameName(other[1], file)) return false;
  }
  return true;
}

/** A UTF-8 byte-order mark, one byte to a character. */
const BOM = '\u00ef\u00bb\u00bf';

/** The same file by name: case doesn't tell two apart on Windows or a Mac. */
function sameName(a: string, b: string): boolean {
  return a === b || (process.platform !== 'linux' && a.toLowerCase() === b.toLowerCase());
}
