import { randomUUID } from 'node:crypto';
import { constants, statSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import type { SetupWrite } from '@otherbench/core/ports/setup-watch.js';
import type { SetupChange, SetupChangeStore, SetupChangeView, SetupChecked, SetupFile, SetupFileView } from '@otherbench/core/ports/store.js';
import { openVerified } from '@otherbench/tools/fs-tools.js';
import { realFolderPath } from '../real-folder.js';
import { contentHash, fingerprint, isTopPath, isWatchedPath, MAX_UNDO_BYTES, pathKey, placeOf, requireHere, scanSetup, type SetupFiles, type SetupScan } from './setup-scan.js';

/** What `beforeHash` says of a file the first look didn't get to, so it may or may not have been there. */
const UNSEEN = 'unseen';
const COVERAGE: Record<SetupChecked, number> = { part: 0, top: 1, all: 2 };
/** Text longer than this isn't sent to the card. */
const MAX_SHOWN_BYTES = 256 * 1024;

export const SETUP_HELD_MESSAGE = "An AI's command changed files that set up Claude Code in this folder. Keep or undo the changes first.";

/** An answer that couldn't be carried out in full; the change is still waiting. `message` is for the user. */
export class SetupAnswerError extends Error {}

/** `change` without its files. */
type Row = Omit<SetupChange, 'files'>;

export interface SetupWatchDeps {
  store: SetupChangeStore;
  /** A change started or stopped waiting. */
  changed: () => void;
  now?: () => number;
  log?: (message: string) => void;
  /** Tests shorten the walk. */
  maxEntries?: number;
}

const isInside = (outer: string, inner: string): boolean => {
  const rel = relative(pathKey(outer), pathKey(inner));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** One folder is the other, or is somewhere in it. Both with links resolved. */
const overlaps = (a: string, b: string): boolean => isInside(a, b) || isInside(b, a);

const byKey = (files: readonly SetupFile[]): SetupFiles => new Map(files.map((f) => [pathKey(f.path), f]));

/**
 * Notices files that set up an AI changed by a command, and holds Claude Code
 * back from the folder until the user keeps or undoes the change
 * (docs/features/setup-changes.md). The rows are on this machine only.
 */
export class SetupWatchService {
  /** Approved writes made while a folder's first look is under way, which it may or may not have seen. */
  private readonly looking = new Set<{ folder: string; writes: SetupWrite[] }>();
  private readonly answering = new Set<string>();

  constructor(private readonly deps: SetupWatchDeps) {}

  /** Stores every setup file in `folder` as it is now, before anything can change one. Throws when that can't be done. */
  async begin(i: { chatId: string; messageId: string; folder: string }): Promise<string> {
    const folder = realFolderPath(i.folder);
    const look = { folder, writes: [] as SetupWrite[] };
    this.looking.add(look);
    try {
      const scan = await this.scan(folder);
      const id = randomUUID();
      this.deps.store.create({ id, chatId: i.chatId, messageId: i.messageId, folder, checked: scan.checked, createdAt: (this.deps.now ?? Date.now)(), files: [...scan.files.values()].map((f) => ({ ...f, afterHash: null })) });
      for (const write of look.writes) this.countIn(id, folder, write);
      return id;
    } finally {
      this.looking.delete(look);
    }
  }

  /** A write the user approved is what the file held all along, for every reply being watched there. */
  approvedWrite(write: SetupWrite): void {
    // Spelt as `begin` spells the folder (long names, on-disk case).
    this.count({ ...write, path: realFolderPath(write.path) });
  }

  private count(write: Omit<SetupWrite, 'bytes'> & { bytes: Uint8Array | null }): void {
    for (const look of this.looking) if (write.bytes !== null && isInside(look.folder, write.path)) look.writes.push(write as SetupWrite);
    for (const row of this.deps.store.list(['open'])) if (isInside(row.folder, write.path)) this.countIn(row.id, row.folder, write);
  }

  private countIn(id: string, folder: string, write: Omit<SetupWrite, 'bytes'> & { bytes: Uint8Array | null }): void {
    const rel = relative(folder, write.path).split(sep).join('/');
    const known = this.deps.store.get(id)?.files.find((f) => pathKey(f.path) === pathKey(rel));
    if (!known && !isWatchedPath(folder, rel)) return;
    // Only part of the file was in the approved call: a change a command made to the rest is still a surprise.
    if (write.from && known?.beforeHash !== contentHash(write.from)) return;
    this.deps.store.setBefore(id, { path: known?.path ?? rel, before: write.bytes && write.bytes.length <= MAX_UNDO_BYTES ? write.bytes : null, beforeHash: write.bytes && contentHash(write.bytes) });
  }

  /** Looks again. What differs waits for the user; with nothing different the row goes. */
  async end(id: string): Promise<{ waiting: boolean; checked: SetupChecked }> {
    const row = this.deps.store.get(id);
    if (row?.state !== 'open') return { waiting: row?.state === 'waiting', checked: row?.checked ?? 'all' };
    let result: { files: SetupFile[]; checked: SetupChecked; surprise: boolean };
    try {
      result = await this.compare(row);
    } catch (err) {
      this.deps.log?.(`setup files in ${row.folder} could not be checked after a reply: ${String((err as NodeJS.ErrnoException)?.code ?? 'error')}`);
      result = { files: [], checked: 'part', surprise: true };
    }
    if (result.surprise) {
      this.deps.store.finish(id, result);
      this.deps.changed();
    } else {
      this.deps.store.remove(id);
    }
    return { waiting: result.surprise, checked: result.checked };
  }

  /** What is different now from when `row` began. */
  private async compare(row: SetupChange): Promise<{ files: SetupFile[]; checked: SetupChecked; surprise: boolean }> {
    const after = await this.scan(row.folder, byKey(row.files));
    // Read again: a write approved while the scan ran is in it now.
    const current = this.deps.store.get(row.id) ?? row;
    const before = byKey(current.files);
    const files: SetupFile[] = [];
    for (const key of new Set([...before.keys(), ...after.files.keys()])) {
      const was = before.get(key);
      const path = was?.path ?? after.files.get(key)!.path;
      if ((after.files.get(key)?.beforeHash ?? null) === (was?.beforeHash ?? null)) continue;
      const now = await fingerprint(row.folder, path, was?.beforeHash?.startsWith('stat:') ?? false);
      if (now.hash === (was?.beforeHash ?? null)) continue;
      const unseen = !was && !(row.checked === 'all' || (row.checked === 'top' && isTopPath(path)));
      files.push({ path, before: was?.before ?? null, beforeHash: was?.beforeHash ?? (unseen ? UNSEEN : null), afterHash: now.hash });
    }
    // Less was looked at than before: a command may have filled the folder to hide something, so that waits too.
    const less = COVERAGE[after.checked] < COVERAGE[row.checked];
    return { files, checked: less ? after.checked : row.checked, surprise: files.length > 0 || less };
  }

  /** Ends what a crash left open. Never throws: one bad row must not stop the server starting. */
  async recover(): Promise<void> {
    this.deps.store.clearAnswered();
    for (const row of this.deps.store.list(['open'])) {
      try {
        if (!statSync(row.folder, { throwIfNoEntry: false })?.isDirectory()) {
          this.deps.log?.(`the folder ${row.folder} is gone, so what a command changed in its setup files is not checked`);
          this.deps.store.remove(row.id);
          continue;
        }
        await this.end(row.id);
      } catch (err) {
        this.deps.log?.(`setup files in ${row.folder} could not be checked at start: ${String((err as NodeJS.ErrnoException)?.code ?? 'error')}`);
      }
    }
  }

  /** The oldest change waiting in this folder, or in one inside or above it. */
  waitingIn(folder: string): SetupChange | null {
    const row = this.near(folder, ['waiting'])[0];
    return row ? this.deps.store.get(row.id) : null;
  }

  /** Null when nothing is watched or waiting near `folder`, so Claude Code may start there at once; otherwise whether it must not. */
  heldIn(folder: string): Promise<boolean> | null {
    const near = this.near(folder, ['waiting', 'open']);
    return near.length === 0 ? null : this.anyHolds(near);
  }

  /** A reply still running holds only once a file has changed: Claude Code would load what its command just planted. */
  private async anyHolds(rows: readonly Row[]): Promise<boolean> {
    if (rows.some((r) => r.state === 'waiting')) return true;
    for (const { id } of rows) {
      const row = this.deps.store.get(id);
      if (!row) continue;
      if (row.state === 'waiting') return true;
      if (row.state !== 'open') continue;
      try {
        if ((await this.compare(row)).surprise) return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  private near(folder: string, states: ('open' | 'waiting')[]): Row[] {
    const rows = this.deps.store.list(states);
    if (rows.length === 0) return [];
    const real = realFolderPath(folder);
    return rows.filter((r) => overlaps(r.folder, real));
  }

  /** What a chat shows: what its own replies changed, and what holds Claude Code back in its folder, whichever chat did it. */
  waitingFor(chatId: string, folder: string | null): SetupChange[] {
    const near = new Set(folder === null ? [] : this.near(folder, ['waiting']).map((r) => r.id));
    return this.deps.store
      .list(['waiting'])
      .filter((r) => r.chatId === chatId || near.has(r.id))
      .flatMap((r) => this.deps.store.get(r.id) ?? []);
  }

  /** When each chat with a change waiting came to need the user, oldest first. */
  waitingSince(): [string, number][] {
    return this.deps.store.list(['waiting']).map((r) => [r.chatId, r.createdAt]);
  }

  waitingChatIds(): string[] {
    return [...new Set(this.deps.store.list(['waiting']).map((r) => r.chatId))];
  }

  /** Keep, or undo. Undo puts back every file it can; the rest stay waiting and a SetupAnswerError names them. */
  async answer(id: string, keep: boolean): Promise<void> {
    if (this.answering.has(id)) throw new SetupAnswerError('This is being answered already.');
    const change = this.deps.store.get(id);
    if (change?.state !== 'waiting') throw new SetupAnswerError('This has been answered already.');
    this.answering.add(id);
    try {
      if (keep) this.deps.store.answer(id, 'kept');
      else await this.undo(change);
    } finally {
      this.answering.delete(id);
      this.deps.changed();
    }
  }

  private async undo(change: SetupChange): Promise<void> {
    if (change.files.length === 0) throw new SetupAnswerError("OtherBench couldn't check this folder, so there is nothing it can undo. Look at the files yourself, then choose Keep.");
    const left: SetupFile[] = [];
    const again: string[] = [];
    const cannot: string[] = [];
    // By path, so a link in a folder's place goes before the files that belong in that folder.
    for (const file of [...change.files].sort((x, y) => (x.path < y.path ? -1 : 1))) {
      const outcome = await this.undoFile(change.folder, file).catch(() => 'cannot' as const);
      if (outcome === 'done') continue;
      left.push(file);
      (outcome === 'again' ? again : cannot).push(file.path);
    }
    if (left.length === 0) {
      this.deps.store.answer(change.id, 'undone');
      return;
    }
    this.deps.store.finish(change.id, { files: left, checked: change.checked });
    const parts = [
      again.length > 0 ? `Changed again since, so not undone: ${again.join(', ')}.` : '',
      cannot.length > 0 ? `Couldn't be undone: ${cannot.join(', ')}.` : '',
    ].filter(Boolean);
    throw new SetupAnswerError(`${parts.join(' ')} Put right what you need to yourself, then choose Keep.`);
  }

  private async undoFile(folder: string, file: SetupFile): Promise<'done' | 'again' | 'cannot'> {
    const now = await fingerprint(folder, file.path, (file.afterHash ?? file.beforeHash)?.startsWith('stat:') ?? false);
    if (now.hash === file.beforeHash) return 'done';
    // A file that is gone by now can be put back over nothing (undoing a link in its folder's place takes it away, say).
    if (now.hash !== file.afterHash && now.hash !== null) return 'again';
    if (!undoable(file)) return 'cannot';
    const path = placeOf(folder, file.path);
    if (now.hash !== null && (file.beforeHash === null || !now.hash.startsWith('sha256:'))) {
      await unlink(path);
      this.count({ path, from: null, bytes: null });
      if (file.beforeHash === null) return 'done';
    }
    const { handle, existed } = await openVerified(folder, file.path, constants.O_RDWR | constants.O_CREAT, { createParents: true, check: (resolved) => requireHere(path, resolved) });
    try {
      // The same file as was just looked at, told by the handle that is about to write it.
      if (existed && contentHash(await handle.readFile()) !== file.afterHash) return 'again';
      const bytes = file.before!;
      if (bytes.length > 0) await handle.write(bytes, 0, bytes.length, 0);
      await handle.truncate(bytes.length);
      this.count({ path, from: null, bytes });
      return 'done';
    } finally {
      await handle.close();
    }
  }

  /** What the card shows. Holds the files' text: for the user only, never a model or a log. */
  async view(change: SetupChange): Promise<SetupChangeView> {
    const files: SetupFileView[] = [];
    for (const file of change.files) files.push(await viewFile(change.folder, file));
    const { id, chatId, messageId, folder, createdAt } = change;
    return { id, chatId, messageId, folder, createdAt, checkedAll: change.checked === 'all', files };
  }

  private scan(folder: string, known?: SetupFiles): Promise<SetupScan> {
    return scanSetup(folder, known, { ...(this.deps.maxEntries === undefined ? {} : { entries: this.deps.maxEntries }) });
  }
}

/** A created file can go; anything else needs its old bytes, and a folder in its place is left alone. */
function undoable(file: SetupFile): boolean {
  if (file.afterHash === 'folder') return false;
  return file.beforeHash === null || file.before !== null;
}

async function viewFile(folder: string, file: SetupFile): Promise<SetupFileView> {
  const kind = file.beforeHash === null ? 'created' : file.afterHash === null ? 'deleted' : 'changed';
  const view = { path: file.path, kind, undoable: undoable(file) } as const;
  const unshown = (note: string): SetupFileView => ({ ...view, before: null, after: null, note });
  const cannotUndo = view.undoable ? null : "can be kept but not undone";
  if (file.beforeHash === UNSEEN) return unshown(`OtherBench hadn't looked at this file before the command ran, so it ${cannotUndo}.`);
  if (file.beforeHash?.startsWith('link:') || file.afterHash?.startsWith('link:')) return unshown(cannotUndo ? `This is or was a link, so it ${cannotUndo}.` : 'This is now a link to another file.');
  if (cannotUndo) return unshown(`This file is too big or couldn't be read, so it ${cannotUndo}.`);
  let after: Uint8Array | null = null;
  if (file.afterHash !== null) {
    const now = await fingerprint(folder, file.path).catch(() => null);
    if (now === null || now.hash !== file.afterHash) return unshown(file.afterHash.startsWith('sha256:') ? 'This file has changed again since.' : "This file can't be shown.");
    if (now.bytes === null) return unshown("This file is too big to show, or can't be read here.");
    after = now.bytes;
  }
  const texts = [file.before, after].map((bytes) => (bytes === null ? null : textOf(bytes)));
  if (texts.includes(undefined)) return unshown("This file isn't text or is too long to show.");
  return { ...view, before: texts[0] ?? null, after: texts[1] ?? null, note: null };
}

/** Undefined for a file that isn't UTF-8 text, or is too long. */
function textOf(bytes: Uint8Array): string | undefined {
  if (bytes.length > MAX_SHOWN_BYTES || bytes.includes(0)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}
