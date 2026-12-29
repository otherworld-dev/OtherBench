import { createHash, randomUUID } from 'node:crypto';
import { constants, statSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { cardLine } from '@otherbench/core/domain/card-text.js';
import type { SetupWrite } from '@otherbench/core/ports/setup-watch.js';
import type { SetupChange, SetupChangeStore, SetupChangeView, SetupChecked, SetupFile, SetupFileView } from '@otherbench/core/ports/store.js';
import { openVerified } from '@otherbench/tools/fs-tools.js';
import { realFolderPath } from '../real-folder.js';
import { contentHash, fingerprint, isTopPath, isWatchedPath, MAX_UNDO_BYTES, pathKey, placeOf, requireHere, scanSetup, type SetupFiles, type SetupScan } from './setup-scan.js';

/** What `beforeHash` says of a file the first look didn't get to, so it may have been there all along: Undo never touches it. */
const UNSEEN = 'unseen';
const COVERAGE: Record<SetupChecked, number> = { part: 0, top: 1, links: 2, all: 3 };
/** Text longer than this isn't sent to the card. */
const MAX_SHOWN_BYTES = 256 * 1024;

export const SETUP_HELD_MESSAGE = "An AI's command changed files that set up Claude Code in this folder. Keep or undo the changes first.";

export const SETUP_AGAIN_MESSAGE = 'These files changed again. Look at them once more.';
const UNCHECKED_MESSAGE = "Undone, but OtherBench couldn't check everything in this folder, so other files may have changed too. Look at the files yourself, then choose Keep.";
const ANSWERED_MESSAGE = 'This has been answered already.';
export const SETUP_RUNNING_MESSAGE = 'You can answer when the reply in that chat ends.';

/** An answer that couldn't be carried out in full; the change is still waiting. `message` is for the user. */
export class SetupAnswerError extends Error {}

/** What one Undo has done so far. */
interface Undone {
  /** Paths in the folder it took away, by `pathKey`. */
  removed: string[];
  /** Other changes waiting that listed a file it put back. */
  touched: Set<string>;
}

/** What a file counts as having been. */
type Before = Pick<SetupFile, 'before' | 'beforeHash'>;

/** An answer or an end being carried out in `folder`. */
interface Turn {
  folder: string;
  over: Promise<void>;
}

/** `change` without its files. */
type Row = Omit<SetupChange, 'files' | 'rest'>;

/** A folder as it is against how it was. */
interface Compared {
  files: SetupFile[];
  rest: SetupFile[];
  checked: SetupChecked;
  surprise: boolean;
}

export interface SetupWatchDeps {
  store: SetupChangeStore;
  /** A change started or stopped waiting. */
  changed: () => void;
  /** A folder is no longer watched for a reply, and nothing had changed there. */
  ended?: () => void;
  now?: () => number;
  log?: (message: string) => void;
  /** Tests shorten the walk. */
  maxEntries?: number;
}

const isInside = (outer: string, inner: string): boolean => {
  const rel = relative(pathKey(outer), pathKey(inner));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/** Runs `act` while it is among `turns`. */
async function during<T>(turns: Set<Turn>, folder: string, act: () => Promise<T>): Promise<T> {
  let done = (): void => {};
  const turn: Turn = { folder, over: new Promise<void>((resolve) => (done = resolve)) };
  turns.add(turn);
  try {
    return await act();
  } finally {
    turns.delete(turn);
    done();
  }
}

/** Those of `turns` now under way near `folder`, to wait for, or null when there are none. */
function busyNear(turns: ReadonlySet<Turn>, folder: string): Promise<unknown> | null {
  const busy = [...turns].filter((turn) => overlaps(turn.folder, folder));
  return busy.length === 0 ? null : Promise.all(busy.map((turn) => turn.over));
}

/** One folder is the other, or is somewhere in it. Both with links resolved. */
export const overlaps = (a: string, b: string): boolean => isInside(a, b) || isInside(b, a);

const byKey = (files: readonly SetupFile[]): SetupFiles => new Map(files.map((f) => [pathKey(f.path), f]));

/** `gone`: deleted or moved, since the folder it was in is there. `away`: that isn't there either, as with a drive that isn't mounted yet, or it can't be told. */
function presence(folder: string): 'here' | 'gone' | 'away' {
  try {
    if (statSync(folder, { throwIfNoEntry: false })) return 'here';
    return statSync(dirname(folder), { throwIfNoEntry: false }) ? 'gone' : 'away';
  } catch {
    return 'away';
  }
}

/** Stands for what a card shows of a change: which files, what each was and is, and how much was checked. */
function versionOf(change: Pick<SetupChange, 'files' | 'checked'>): string {
  const files = change.files.map((f) => [f.path, f.beforeHash, f.afterHash]).sort((a, b) => (a[0]! < b[0]! ? -1 : 1));
  return createHash('sha256').update(JSON.stringify([change.checked, files])).digest('hex');
}

/**
 * Notices files that set up an AI changed by a command, and holds Claude Code
 * back from the folder until the user keeps or undoes the change
 * (docs/features/setup-changes.md). The rows are on this machine only.
 */
export class SetupWatchService {
  /** Approved writes and undone files while a folder's first look is under way, which it may or may not have seen. */
  private readonly looking = new Set<{ folder: string; count: ((id: string) => void)[] }>();
  private readonly answering = new Set<string>();
  /** Open rows whose reply is over but that couldn't be ended (their drive was away, say): ended the next time one is looked at. */
  private readonly over = new Set<string>();
  /** Open rows a held chat was told of. */
  private readonly announced = new Set<string>();
  /** OtherBench's own changes to setup files under way: no first look starts near one, or a reply would be blamed for it. */
  private readonly own = new Set<Turn>();
  /** The answers and ends under way: one at a time in overlapping folders, or one could store or put back what another has just undone. */
  private readonly turns = new Set<Turn>();

  constructor(private readonly deps: SetupWatchDeps) {}

  /** Stores every setup file in `folder` as it is now, before anything can change one. Throws when that can't be done. */
  async begin(i: { chatId: string; messageId: string; folder: string }): Promise<string> {
    const folder = realFolderPath(i.folder);
    for (let busy = busyNear(this.own, folder); busy !== null; busy = busyNear(this.own, folder)) await busy;
    const look = { folder, count: [] as ((id: string) => void)[] };
    this.looking.add(look);
    try {
      const scan = await this.scan(folder);
      const id = randomUUID();
      this.deps.store.create({ id, chatId: i.chatId, messageId: i.messageId, folder, checked: scan.checked, createdAt: (this.deps.now ?? Date.now)(), files: [...scan.files.values()].map((f) => ({ ...f, afterHash: null })) });
      for (const count of look.count) count(id);
      return id;
    } finally {
      this.looking.delete(look);
    }
  }

  /** A write the user approved is what the file held all along, for every reply being watched there. */
  approvedWrite(write: SetupWrite): void {
    // Spelt as `begin` spells the folder (long names, on-disk case).
    const path = realFolderPath(write.path);
    for (const look of this.looking) if (isInside(look.folder, path)) look.count.push((id) => this.countIn(id, look.folder, { ...write, path }));
    for (const row of this.deps.store.list(['open', 'waiting'])) if (isInside(row.folder, path)) this.countIn(row.id, row.folder, { ...write, path });
  }

  private countIn(id: string, folder: string, write: SetupWrite): void {
    const { rel, listed, known } = this.fileIn(id, folder, write.path);
    // What a card lists stays as it is until it is answered.
    if (listed || (!known && !isWatchedPath(folder, rel))) return;
    // Only part of the file was in the approved call: a change a command made to the rest is still a surprise.
    if (write.from && known?.beforeHash !== contentHash(write.from)) return;
    this.deps.store.setBefore(id, { path: known?.path ?? rel, before: write.bytes.length <= MAX_UNDO_BYTES ? write.bytes : null, beforeHash: contentHash(write.bytes) });
  }

  /**
   * An Undo of `change` put `path` back as it was before that. Every change that began LATER may have taken what a
   * command planted for how the file was all along, so to those, what is there now is. One that began earlier knows
   * better, and is never told otherwise.
   */
  private restored(change: SetupChange, path: string, { before, beforeHash }: Before, undone: Undone): void {
    const setIn = (id: string, folder: string): void => {
      const { rel, known } = this.fileIn(id, folder, path);
      if (known || isWatchedPath(folder, rel)) this.deps.store.setBefore(id, { path: known?.path ?? rel, before: before ?? (known?.beforeHash === beforeHash ? known.before : null), beforeHash });
    };
    for (const look of this.looking) if (isInside(look.folder, path)) look.count.push((id) => setIn(id, look.folder));
    let later = false;
    for (const row of this.deps.store.list(['open', 'waiting'])) {
      if (row.id === change.id) later = true;
      else if (isInside(row.folder, path)) {
        if (this.fileIn(row.id, row.folder, path).listed) undone.touched.add(row.id);
        if (later) setIn(row.id, row.folder);
      }
    }
  }

  /** What a change knows of the file at `path`. `listed`: it is on its card. */
  private fileIn(id: string, folder: string, path: string): { rel: string; listed: boolean; known: SetupFile | undefined } {
    const rel = relative(folder, path).split(sep).join('/');
    const row = this.deps.store.get(id);
    const isIt = (f: SetupFile): boolean => pathKey(f.path) === pathKey(rel);
    const inFiles = row?.files.find(isIt);
    return { rel, listed: row?.state === 'waiting' && inFiles !== undefined, known: inFiles ?? row?.rest.find(isIt) };
  }

  /**
   * Runs `act` once none is under way in a folder that overlaps `folder`. It waits only for those under way, never for
   * another that waits, and `act` never takes a turn itself: so no two can wait for each other, and a folder that
   * doesn't answer holds up only those around and inside it.
   */
  private async inTurn<T>(folder: string, act: () => Promise<T>): Promise<T> {
    for (let busy = busyNear(this.turns, folder); busy !== null; busy = busyNear(this.turns, folder)) await busy;
    return during(this.turns, folder, act);
  }

  /**
   * Runs `act`, a change OtherBench itself makes to setup files in `folder`, unless a reply is being watched or a
   * change waits for an answer near there: false then, and nothing was run. A reply that is to be watched there
   * meanwhile waits for `act`, so no card ever blames it for the change. One that waited has begun its first look by the
   * time this returns, so of several changes made one by one it waits for only one.
   */
  async whileUnwatched(folder: string, act: () => Promise<void>): Promise<boolean> {
    const real = realFolderPath(folder);
    // Checked and entered in one step.
    if (this.near(folder, ['open', 'waiting']).length > 0 || [...this.looking].some((look) => overlaps(look.folder, real)) || busyNear(this.turns, real) !== null) return false;
    try {
      await during(this.own, real, act);
    } finally {
      await new Promise((resolve) => setImmediate(resolve));
    }
    return true;
  }

  /** Looks again. What differs waits for the user; with nothing different the row goes. One that can't be ended stays open, for later. */
  async end(id: string): Promise<{ waiting: boolean; checked: SetupChecked }> {
    const row = this.deps.store.get(id);
    return row ? this.inTurn(row.folder, () => this.endNow(id)) : { waiting: false, checked: 'all' };
  }

  private async endNow(id: string): Promise<{ waiting: boolean; checked: SetupChecked }> {
    const row = this.deps.store.get(id);
    if (row?.state !== 'open') return { waiting: row?.state === 'waiting', checked: row?.checked ?? 'all' };
    try {
      if (presence(row.folder) === 'away') throw new Error(`${row.folder} is not there now`);
      const result = await this.look(row);
      if (result.surprise) this.deps.store.finish(id, result);
      else this.deps.store.remove(id);
      const told = this.announced.delete(id);
      this.over.delete(id);
      if (result.surprise || told) this.deps.changed();
      if (!result.surprise) this.deps.ended?.();
      return { waiting: result.surprise, checked: result.checked };
    } catch (err) {
      this.over.add(id);
      throw err;
    }
  }

  /** `compare`; a folder that can't be read is a surprise with no files to show, and everything known of it is kept. */
  private async look(row: SetupChange): Promise<Compared> {
    try {
      return await this.compare(row);
    } catch (err) {
      this.deps.log?.(`setup files in ${row.folder} could not be checked: ${String((err as NodeJS.ErrnoException)?.code ?? 'error')}`);
      const current = this.deps.store.get(row.id) ?? row;
      return { files: [], rest: unchanged([...current.files, ...current.rest]), checked: 'part', surprise: true };
    }
  }

  /** What is different now from when `row` began, whether it is open or waiting. */
  private async compare(row: SetupChange): Promise<Compared> {
    const after = await this.scan(row.folder, byKey([...row.files, ...row.rest]));
    // Read again: a write approved while the scan ran is in it now.
    const current = this.deps.store.get(row.id) ?? row;
    const before = byKey([...current.files, ...current.rest]);
    const files: SetupFile[] = [];
    for (const key of new Set([...before.keys(), ...after.files.keys()])) {
      const was = before.get(key);
      const path = was?.path ?? after.files.get(key)!.path;
      if ((after.files.get(key)?.beforeHash ?? null) === (was?.beforeHash ?? null)) continue;
      const now = await fingerprint(row.folder, path, was?.beforeHash?.startsWith('stat:') ?? false);
      if (now.hash === (was?.beforeHash ?? null) || (now.hash === null && was?.beforeHash === UNSEEN)) continue;
      // Only a file the first look would have come to by itself is known to be new: what a link leads to may be the user's own, there all along.
      const looked = after.own.has(key) && (COVERAGE[row.checked] >= COVERAGE.links || (row.checked === 'top' && isTopPath(path)));
      const unseen = !was && !looked;
      files.push({ path, before: was?.before ?? null, beforeHash: was?.beforeHash ?? (unseen ? UNSEEN : null), afterHash: now.hash });
    }
    // Less was looked at than before: a command may have filled the folder to hide something, so that waits too.
    const less = COVERAGE[after.checked] < COVERAGE[row.checked];
    const changed = new Set(files.map((f) => pathKey(f.path)));
    const rest = unchanged([...before].filter(([key]) => !changed.has(key)).map(([, f]) => f));
    return { files, rest, checked: less ? after.checked : row.checked, surprise: files.length > 0 || less };
  }

  /** Ends what a crash left open. Never throws: one bad row must not stop the server starting. */
  async recover(): Promise<void> {
    this.deps.store.clearAnswered();
    for (const row of this.deps.store.list(['open'])) {
      try {
        const there = presence(row.folder);
        if (there === 'gone') {
          this.deps.log?.(`the folder ${row.folder} is gone, so what a command changed in its setup files is not checked`);
          this.deps.store.remove(row.id);
          continue;
        }
        if (there === 'away') {
          this.over.add(row.id);
          this.deps.log?.(`the folder ${row.folder} is not there now, so its setup files are checked once it is`);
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
      const row = await this.current(id);
      if (row?.state === 'waiting') return true;
      if (row?.state !== 'open' || !this.canLook(row)) continue;
      if (!(await this.look(row)).surprise) continue;
      // Whoever shows the held chat reads again, and finds the card.
      this.announced.add(id);
      this.deps.changed();
      return true;
    }
    return false;
  }

  /** The row as it is, ended first when its reply is over and it can be. */
  private async current(id: string): Promise<SetupChange | null> {
    const row = this.deps.store.get(id);
    if (row?.state === 'open' && this.over.has(id) && presence(row.folder) === 'here') await this.end(id).catch(() => {});
    return this.deps.store.get(id);
  }

  /** An open row whose folder isn't there says nothing about the folders around it. One that vanished during its own reply does. */
  private canLook(row: SetupChange): boolean {
    const there = presence(row.folder);
    return there === 'here' || (there === 'gone' && !this.over.has(row.id));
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

  /** What replies still running in other chats have changed so far near `folder`: it holds Claude Code back there, and can't be answered yet. */
  async runningFor(chatId: string, folder: string | null): Promise<SetupChange[]> {
    const found: SetupChange[] = [];
    for (const { id } of folder === null ? [] : this.near(folder, ['open'])) {
      const row = await this.current(id);
      if (row?.state !== 'open' || row.chatId === chatId || !this.canLook(row)) continue;
      const { surprise, ...now } = await this.look(row);
      // Ended meanwhile: it is among those waiting by now, or gone.
      if (surprise && this.deps.store.get(id)?.state === 'open') found.push({ ...row, ...now });
    }
    return found;
  }

  isRunning(id: string): boolean {
    return this.deps.store.get(id)?.state === 'open';
  }

  /** When each chat with a change waiting came to need the user, oldest first. */
  waitingSince(): [string, number][] {
    return this.deps.store.list(['waiting']).map((r) => [r.chatId, r.createdAt]);
  }

  waitingChatIds(): string[] {
    return [...new Set(this.deps.store.list(['waiting']).map((r) => r.chatId))];
  }

  /**
   * Keep, or undo, what the card showed: `version` is its `SetupChangeView.version`. Anything else in the folder's
   * setup files by now stays waiting, as it is now, with a SetupAnswerError. Undo puts back every file it can; the
   * rest stay waiting too, named in the error.
   */
  async answer(id: string, keep: boolean, version: string): Promise<void> {
    if (this.answering.has(id)) throw new SetupAnswerError('This is being answered already.');
    this.answering.add(id);
    const touched = new Set<string>();
    try {
      const folder = this.deps.store.get(id)?.folder;
      if (folder === undefined) throw new SetupAnswerError(ANSWERED_MESSAGE);
      await this.inTurn(folder, async () => {
        const change = this.deps.store.get(id);
        if (change?.state === 'open') throw new SetupAnswerError(SETUP_RUNNING_MESSAGE);
        if (change?.state !== 'waiting') throw new SetupAnswerError(ANSWERED_MESSAGE);
        if (version !== versionOf(change)) throw new SetupAnswerError(SETUP_AGAIN_MESSAGE);
        if (keep) await this.keep(change);
        else await this.undo(change, touched);
      });
    } finally {
      try {
        // Each in a turn of its own folder, which may be wider than this one's.
        for (const other of touched) await this.dropIfSame(other);
      } finally {
        this.answering.delete(id);
        this.deps.changed();
      }
    }
  }

  private async keep(change: SetupChange): Promise<void> {
    const now = await this.look(change);
    if (now.surprise && versionOf(now) !== versionOf(change)) {
      this.deps.store.finish(change.id, now);
      throw new SetupAnswerError(SETUP_AGAIN_MESSAGE);
    }
    this.deps.store.answer(change.id, 'kept');
  }

  /** `touched` is filled with the other changes waiting that listed a file it put back. */
  private async undo(change: SetupChange, touched: Set<string>): Promise<void> {
    if (change.files.length === 0) throw new SetupAnswerError("OtherBench couldn't check this folder, so there is nothing it can undo. Look at the files yourself, then choose Keep.");
    const again: string[] = [];
    const cannot: string[] = [];
    const undone: Undone = { removed: [], touched };
    // By path, so a link in a folder's place goes before the files that belong in that folder.
    for (const file of [...change.files].sort((x, y) => (x.path < y.path ? -1 : 1))) {
      const outcome = await this.undoFile(change, file, undone).catch(() => 'cannot' as const);
      if (outcome === 'done') continue;
      (outcome === 'again' ? again : cannot).push(file.path);
    }
    // What is left, and whatever else changed since the card was made.
    const now = await this.look(this.deps.store.get(change.id) ?? change);
    if (nothingLeft(now)) {
      this.deps.store.answer(change.id, 'undone');
      return;
    }
    this.deps.store.finish(change.id, now);
    if (!now.surprise) throw new SetupAnswerError(UNCHECKED_MESSAGE);
    if (again.length + cannot.length === 0) throw new SetupAnswerError(SETUP_AGAIN_MESSAGE);
    const parts = [
      again.length > 0 ? `Changed again since, so not undone: ${again.join(', ')}.` : '',
      cannot.length > 0 ? `Couldn't be undone: ${cannot.join(', ')}.` : '',
    ].filter(Boolean);
    throw new SetupAnswerError(`${parts.join(' ')} Put right what you need to yourself, then choose Keep.`);
  }

  /** Ends another waiting change that an Undo left with no difference, unless it couldn't check everything: the user was told so, and only they can say that is fine. */
  private async dropIfSame(id: string): Promise<void> {
    const folder = this.deps.store.get(id)?.folder;
    if (folder === undefined) return;
    await this.inTurn(folder, async () => {
      const row = this.deps.store.get(id);
      if (row?.state !== 'waiting') return;
      const now = await this.look(row);
      if (nothingLeft(now)) this.deps.store.remove(id);
      // Nothing it listed is left, but something else has changed since, or may have: that is what its card shows now.
      else if (!now.surprise || row.files.length === 0) this.deps.store.finish(id, now);
    });
  }

  private async undoFile(change: SetupChange, file: SetupFile, undone: Undone): Promise<'done' | 'again' | 'cannot'> {
    const { folder } = change;
    const done = (): 'done' => {
      this.restored(change, join(folder, file.path), file, undone);
      return 'done';
    };
    const now = await fingerprint(folder, file.path, (file.afterHash ?? file.beforeHash)?.startsWith('stat:') ?? false);
    if (now.hash === file.beforeHash) return done();
    // Gone because this Undo took away a link in its folder's place: put back over nothing.
    const key = pathKey(file.path);
    const byUs = now.hash === null && undone.removed.some((gone) => key.startsWith(`${gone}/`));
    if (now.hash !== file.afterHash && !byUs) return 'again';
    if (!undoable(file)) return 'cannot';
    const path = placeOf(folder, file.path);
    if (now.hash !== null && (file.beforeHash === null || !now.hash.startsWith('sha256:'))) {
      await unlink(path);
      undone.removed.push(key);
      if (file.beforeHash === null) return done();
      now.hash = null;
    }
    // Made anew only where nothing was: one that has gone since the look above has changed again.
    const { handle, existed } = await openVerified(folder, file.path, constants.O_RDWR | (now.hash === null ? constants.O_CREAT : 0), { createParents: true, check: (resolved) => requireHere(path, resolved) });
    try {
      // The same file as was just looked at, told by the handle that is about to write it.
      if (existed && contentHash(await handle.readFile()) !== file.afterHash) return 'again';
      const bytes = file.before!;
      if (bytes.length > 0) await handle.write(bytes, 0, bytes.length, 0);
      await handle.truncate(bytes.length);
      return done();
    } finally {
      await handle.close();
    }
  }

  /** What the card shows. Holds the files' text: for the user only, never a model or a log. */
  async view(change: SetupChange): Promise<SetupChangeView> {
    const files: SetupFileView[] = [];
    for (const file of change.files) files.push(await viewFile(change.folder, file));
    const { id, chatId, messageId, folder, createdAt } = change;
    return { id, chatId, messageId, folder, createdAt, checkedAll: change.checked === 'all', version: versionOf(change), running: change.state === 'open', files };
  }

  private scan(folder: string, known?: SetupFiles): Promise<SetupScan> {
    return scanSetup(folder, known, { ...(this.deps.maxEntries === undefined ? {} : { entries: this.deps.maxEntries }) });
  }
}

/** A change that waited is over by itself only when nothing differs and everything was looked at, before (`compare` never gives more than the row had) and now. */
const nothingLeft = (now: Compared): boolean => !now.surprise && now.checked === 'all';

/** Files that are as they were. One that wasn't there, or may not have been, is nothing to keep. */
const unchanged = (files: readonly Omit<SetupFile, 'afterHash'>[]): SetupFile[] => files.filter((f) => f.beforeHash !== null && f.beforeHash !== UNSEEN).map((f) => ({ ...f, afterHash: f.beforeHash }));

/** Where a link leads, as text for the card; null for anything else. */
const linkTarget = (hash: string | null): string | null => (hash?.startsWith('link:') ? cardLine(hash.slice(5).replace(/(?<=[^:\\/])[\\/]$/, ''), 500) : null);

/** The card can't show what the file held before: Undo would put back something the user never saw. */
const unshownBefore = (file: SetupFile): boolean => file.before !== null && textOf(file.before) === undefined;

/** A created file can go; anything else needs its old bytes, and a folder in its place is left alone. */
function undoable(file: SetupFile): boolean {
  if (file.afterHash === 'folder' || unshownBefore(file)) return false;
  return file.beforeHash === null || file.before !== null;
}

async function viewFile(folder: string, file: SetupFile): Promise<SetupFileView> {
  const kind = file.beforeHash === null ? 'created' : file.afterHash === null ? 'deleted' : 'changed';
  const view = { path: file.path, kind, undoable: undoable(file) } as const;
  // What Undo would put back is shown even when what is there now can't be.
  const before = view.undoable && file.before !== null ? (textOf(file.before) ?? null) : null;
  const unshown = (note: string): SetupFileView => ({ ...view, before, after: null, note });
  const cannotUndo = view.undoable ? null : "can be kept but not undone";
  const [from, to] = [linkTarget(file.beforeHash), linkTarget(file.afterHash)];
  const now = to === null ? '' : `This is now a link to ${to}`;
  if (file.beforeHash === UNSEEN) return unshown(`${now && `${now}. `}OtherBench hadn't looked at this file before the command ran, so it ${cannotUndo}.`);
  if (from !== null) return unshown(`${now ? `${now}. It led` : 'This was a link'} to ${from} before. It ${cannotUndo}.`);
  if (unshownBefore(file)) return unshown(kind === 'deleted' ? "This file isn't text or is too long to show, so it can be kept but can't be put back from here." : `${now && `${now}. `}What this file held before isn't text or is too long to show, so the change can be kept but not undone.`);
  if (to !== null) return unshown(cannotUndo ? `${now}, and ${cannotUndo}.` : `${now}.`);
  if (cannotUndo) return unshown(`This file is too big or couldn't be read, so it ${cannotUndo}.`);
  let after: Uint8Array | null = null;
  if (file.afterHash !== null) {
    const now = await fingerprint(folder, file.path).catch(() => null);
    if (now === null || now.hash !== file.afterHash) return unshown(file.afterHash.startsWith('sha256:') ? 'This file has changed again since.' : "This file can't be shown.");
    if (now.bytes === null) return unshown("This file is too big to show, or can't be read here.");
    after = now.bytes;
  }
  const text = after === null ? null : textOf(after);
  if (text === undefined) return unshown("This file isn't text or is too long to show.");
  return { ...view, before, after: text, note: null };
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
