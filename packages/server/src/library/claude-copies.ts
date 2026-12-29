import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, type Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { containPath } from '@otherbench/core/domain/paths.js';
import { isSecretSkillPath, parseSkill, SKILL_NAME, type Skill } from '@otherbench/core/domain/skills.js';
import type { SkillCopyState } from '@otherbench/core/types/skill-library.js';
import { fileForClaude, hashSkillFiles, isInUse, readSkillFolder, type SkillFile } from './skills.js';

/** In each copy, `{ "hash": ..., "by": ... }`: of its other files, and which OtherBench made it. */
export const COPY_MARKER = '.otherbench-copy.json';

/**
 * What Claude Code has of a library skill. 'edited' is also a copy that can't be told to be unchanged. For 'off',
 * `CopiesInput.problem` was told why when that isn't plain. It is what is there after the run, whatever went wrong.
 */
export type CopyState = SkillCopyState;

export interface CopiesInput {
  library: Skill[];
  /** `skills` in a Claude folder (the config folder, or a project's `.claude`). */
  claudeSkillsDir: string;
  pluginSkillNames: ReadonlySet<string>;
  /** Which OtherBench this is: it only ever changes its own copies, so two that share a Claude folder leave each other's alone. */
  owner: string;
  /** Skills in the library that can't be read now: a copy of one stays as it is. */
  unreadable?: ReadonlySet<string>;
  /** The skills that may be copied where there is no copy yet; absent, all of them. */
  mayAdd?: ReadonlySet<string>;
  /** Told what went wrong, for one skill or (null) for them all. */
  problem?: (name: string | null, problem: string) => void;
  /** Something had a file open, so another run soon may do what this one couldn't. */
  again?: () => void;
  /** Every change is made in a call of this, one skill at a time. False: it wasn't run, and this run changes nothing more. */
  change?: (act: () => Promise<void>) => Promise<boolean>;
  /** Asked before each change to a copy that is there: while true, none is replaced or taken away. A new one may still be added. */
  hold?: () => boolean;
  /** Asked before each skill. */
  stopped?: () => boolean;
}

/** Why something wasn't done, in words for the Skills page. */
export class CopyProblem extends Error {
  /** `busy`: something had a file open. */
  constructor(message: string, readonly busy = false) {
    super(message);
  }
}
const isBusy = (err: unknown): boolean => (err instanceof CopyProblem ? err.busy : isInUse(err));

/** What is at a skill's name in a `skills` folder. */
type Found = { is: 'nothing' } | { is: 'theirs' } | { is: 'edited'; busy?: boolean } | Ours;
/** Our own copy, unchanged. `files` has its marker too. */
interface Ours {
  is: 'ours';
  hash: string;
  files: SkillFile[];
}

const ANOTHER_DRIVE = "It is on another drive than OtherBench's data folder, so it can't be moved there. Move it out of the way yourself.";
const LINKED = 'There is a link on the way to it, so OtherBench leaves it alone.';
const MAY_HOLD = 'It may hold your own changes.';
const TRIES = 5;

/** The last run in each folder: one at a time in each. */
const running = new Map<string, Promise<unknown>>();
export async function inTurn<T>(dir: string, act: () => Promise<T>): Promise<T> {
  const key = process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir);
  const mine = (running.get(key) ?? Promise.resolve()).then(act, act);
  running.set(key, mine);
  try {
    return await mine;
  } finally {
    if (running.get(key) === mine) running.delete(key);
  }
}

/**
 * Makes the copies in one `skills` folder match the library: new skills copied, changed ones replaced, removed ones
 * taken away. It changes only a folder that holds this OtherBench's marker and exactly the files the marker was made
 * for. Anything else (no marker, a file changed, added or missing, a link anywhere) is left as it is.
 *
 * A copy is made ready in a folder beside the others, one level too deep for Claude Code to see, and renamed into
 * place. Files are deleted one by one, by name, never a folder with whatever is in it. A failure is told to `problem`
 * and never thrown.
 */
export function syncClaudeCopies(i: CopiesInput): Promise<Map<string, CopyState>> {
  return inTurn(i.claudeSkillsDir, () => syncNow(i));
}

async function syncNow(i: CopiesInput): Promise<Map<string, CopyState>> {
  const states = new Map<string, CopyState>(i.library.map((skill) => [skill.name, i.pluginSkillNames.has(skill.name) ? 'from-plugin' : 'off']));
  const problem = (name: string | null, err: unknown): void => {
    i.problem?.(name, copyProblemText(err));
    if (isBusy(err)) i.again?.();
  };
  let refused = false;
  const change = async (act: () => Promise<void>): Promise<boolean> => {
    if (refused) return false;
    if (i.change) refused = !(await i.change(act));
    else await act();
    return !refused;
  };
  const held = (): boolean => {
    if (!i.hold?.()) return false;
    i.again?.();
    return true;
  };
  const place = new Place(i.claudeSkillsDir);
  /** What is at a name. One that only can't be read now is worth another try. */
  const lookAt = async (name: string): Promise<Found> => {
    const found = await look(place, [name], i.owner);
    if (found.is === 'edited' && found.busy) i.again?.();
    return found;
  };
  const wanted = new Set(i.library.filter((skill) => !i.pluginSkillNames.has(skill.name)).map((skill) => skill.name));
  /** Skills of which something of the user's is still in a work folder: its place stays free for it. */
  const kept = new Set<string>();
  try {
    if (!(await place.hasClaude())) return states;
    if (await place.exists()) {
      // Before anything is copied: what an earlier run moved out of the way goes back first.
      for (const work of await readdir(place.dir)) {
        if (!work.startsWith(workPrefix(i.owner))) continue;
        if (i.stopped?.()) return states;
        const name = nameOfWork(work, i.owner);
        try {
          await change(() => tidyUp(place, work, name, i.owner));
        } catch (err) {
          if (name !== null && (await statOf(join(place.dir, work, OLD)).catch(() => true)) !== null) kept.add(name);
          problem(name, err);
        }
      }
      for (const entry of await readdir(place.dir)) {
        if (i.stopped?.()) return states;
        // Where letter case doesn't count, a copy whose folder's case was changed is still the one at its name. Elsewhere nothing is there.
        const name = entry.toLowerCase();
        if (!SKILL_NAME.test(name) || wanted.has(name) || (i.unreadable?.has(name) && !i.pluginSkillNames.has(name))) continue;
        try {
          const found = await lookAt(name);
          if (found.is === 'ours' && !held()) await change(() => swap(place, name, i.owner, found, null));
        } catch (err) {
          problem(name, err);
        }
      }
    }
  } catch (err) {
    problem(null, err);
    return states;
  }
  for (const skill of i.library) {
    if (i.stopped?.()) return states;
    if (!wanted.has(skill.name) || !SKILL_NAME.test(skill.name)) continue;
    try {
      const found = await lookAt(skill.name);
      states.set(skill.name, STATE_OF[found.is]);
      if (found.is === 'theirs' || found.is === 'edited') continue;
      if (found.is === 'nothing' && (kept.has(skill.name) || (i.mayAdd && !i.mayAdd.has(skill.name)))) continue;
      const files = await filesOf(skill);
      const hash = hashSkillFiles(files);
      if (found.is === 'ours' && (found.hash === hash || held())) continue;
      const marker: SkillFile = { path: COPY_MARKER, bytes: Buffer.from(`${JSON.stringify({ hash, by: i.owner })}\n`), executable: false };
      const done = await change(async () => {
        await place.make();
        await swap(place, skill.name, i.owner, found.is === 'ours' ? found : null, { is: 'ours', hash, files: [...files, marker] });
      });
      if (done) states.set(skill.name, 'copied');
    } catch (err) {
      // The older copy may be there still, or the user's folder, or nothing.
      states.set(skill.name, await look(place, [skill.name], i.owner).then((now) => STATE_OF[now.is], () => 'off' as const));
      if (!(err instanceof Edited)) problem(skill.name, err);
      else if (err.busy) i.again?.();
    }
  }
  return states;
}

const STATE_OF = { nothing: 'off', theirs: 'own-copy', edited: 'edited', ours: 'copied' } as const satisfies Record<Found['is'], CopyState>;

/**
 * The files of a library skill as they are copied: no secret, no marker (a skill imported from a copy has one), and
 * nothing that could make Claude Code run something unasked (`claude-skill.ts`). Refused when they aren't the ones the
 * library listed.
 */
async function filesOf(skill: Skill): Promise<SkillFile[]> {
  const read = await readSkillFolder(resolve(skill.folder, '..', '..', '..'), [basename(dirname(dirname(skill.folder))), basename(dirname(skill.folder)), basename(skill.folder)]);
  if ('problem' in read) throw new CopyProblem(read.problem, read.busy);
  if (hashSkillFiles(read.files) !== skill.hash) throw new CopyProblem('The skill changed while it was being copied.', true);
  return read.files.flatMap((file) => {
    if (isMarker(file.path) || isSecretSkillPath(file.path)) return [];
    const { bytes } = fileForClaude(file);
    return bytes === null ? [] : [{ ...file, bytes }];
  });
}

const isMarker = (path: string): boolean => path.toLowerCase() === COPY_MARKER;

/** The copy was changed at the very moment it was to be replaced, and has been put back. */
class Edited extends CopyProblem {
  constructor(busy: boolean) {
    super('It was changed just now, so it was left as it is.', busy);
  }
}

/** One folder, in the folder OtherBench was given (a Claude folder, the data folder), and the paths in it. */
export class Place {
  /** The Claude folder it is in. */
  private readonly base: string;
  private readonly name: string;

  constructor(readonly dir: string) {
    this.base = dirname(dir);
    this.name = basename(dir);
  }

  /** The names on the way to a path in it, from the Claude folder. */
  parts(inside: string[]): [string, string[]] {
    return [this.base, [this.name, ...inside]];
  }

  /** False when there is no Claude folder. Throws when it is a link or not a folder. */
  async hasClaude(): Promise<boolean> {
    return isFolder(this.base, "Claude's folder is a link, so OtherBench leaves it alone.");
  }

  async exists(): Promise<boolean> {
    return isFolder(this.dir, "Claude's skills folder is a link, so OtherBench leaves it alone.");
  }

  async make(): Promise<void> {
    this.at([]);
    // It is there as a rule, or another OtherBench may have just made it.
    await mkdir(this.dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
    this.at([]);
  }

  /** The full path of something in it, checked anew each time: throws when there is a link anywhere on the way, or it is one. None is followed to tell. */
  at(inside: string[]): string {
    const path = join(this.base, this.name, ...inside);
    let on = this.base;
    for (const part of ['', this.name, ...inside]) {
      on = join(on, part);
      const stat = lstatSync(on, { throwIfNoEntry: false });
      if (stat === undefined) break;
      if (stat.isSymbolicLink()) throw new CopyProblem(LINKED);
    }
    try {
      if (containPath(this.base, path) === join(containPath(this.base, '.'), this.name, ...inside)) return path;
    } catch {
      // Out of the Claude folder: refused below.
    }
    throw new CopyProblem(LINKED);
  }
}

export async function statOf(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

async function isFolder(path: string, isLink: string): Promise<boolean> {
  const stat = await statOf(path);
  if (stat === null) return false;
  if (stat.isSymbolicLink()) throw new CopyProblem(isLink);
  if (!stat.isDirectory()) throw new CopyProblem(`${path} isn't a folder.`);
  return true;
}

/**
 * What is at `inside`. `expected` is the name the skill in it must have: a copy put under another name by hand is that
 * person's own.
 */
async function look(place: Place, inside: string[], owner: string, expected: string | null = inside.at(-1)!): Promise<Found> {
  const path = join(place.dir, ...inside);
  const stat = await statOf(path);
  if (stat === null) return { is: 'nothing' };
  if (stat.isSymbolicLink() || !stat.isDirectory()) return { is: 'theirs' };
  if ((await statOf(join(path, COPY_MARKER))) === null) return { is: 'theirs' };
  // From here it has a marker: ours only when every file is what we wrote. A secret put in it since isn't even opened.
  const read = await readSkillFolder(...place.parts(inside), isSecretSkillPath);
  if ('problem' in read) return { is: 'edited', busy: read.busy ?? false };
  const marker = markerOf(read.files);
  if (marker === null) return { is: 'edited' };
  if (marker.by !== owner) return { is: 'theirs' };
  const files = read.files.filter((file) => file.path !== COPY_MARKER);
  const emptyFolder = read.folders.some((folder) => !files.some((file) => file.path.startsWith(`${folder}/`)));
  if (emptyFolder || hashSkillFiles(files) !== marker.hash) return { is: 'edited' };
  const skill = parseSkill(files.find((file) => file.path === 'SKILL.md')?.bytes.toString('utf8') ?? '');
  if ('problem' in skill) return { is: 'edited' };
  if (expected !== null && skill.name !== expected) return { is: 'theirs' };
  return { is: 'ours', hash: marker.hash, files: read.files };
}

function markerOf(files: SkillFile[]): { hash: string; by: string } | null {
  try {
    const value: unknown = JSON.parse(files.find((file) => file.path === COPY_MARKER)?.bytes.toString('utf8') ?? '');
    if (typeof value !== 'object' || value === null) return null;
    const { hash, by } = value as { hash?: unknown; by?: unknown };
    return typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash) && typeof by === 'string' && by !== '' ? { hash, by } : null;
  } catch {
    return null;
  }
}

/** The start of the names of this OtherBench's work folders. Another's are never touched, as it may be at work in them. */
const workPrefix = (owner: string): string => `.otherbench-${createHash('sha256').update(owner).digest('hex').slice(0, 12)}-`;
/** One is for one skill, whose name is in it (`mkdtemp` adds six letters or digits): what is in it may not tell any more. */
const workStart = (owner: string, name: string): string => `${workPrefix(owner)}${name}-`;
/** In a work folder: the copy being made, and the one it replaces. */
const NEW = 'new';
const OLD = 'old';

/** The skill a work folder is for, or null when its name doesn't say. */
function nameOfWork(work: string, owner: string): string | null {
  const name = /^(.+)-[A-Za-z0-9]{6}$/.exec(work.slice(workPrefix(owner).length))?.[1] ?? '';
  return SKILL_NAME.test(name) ? name : null;
}

/** Where a file of this skill's copy may be for a moment, below the `skills` folder: for asking git whether it would show it. */
export function workPathsOf(owner: string, name: string, file: string): string[] {
  return [NEW, OLD].map((part) => `${workStart(owner, name)}${randomBytes(3).toString('hex')}/${part}/${file}`);
}

/**
 * Takes our copy `old` away (null: there is none), and puts `next` in its place (null: nothing). The old one is first
 * renamed out of the way and looked at once more there, where no editor finds it: changed after all, it goes back.
 */
async function swap(place: Place, name: string, owner: string, old: Ours | null, next: Ours | null): Promise<void> {
  const work = basename(await mkdtemp(place.at([workStart(owner, name)])));
  try {
    if (next) {
      await write(place, [work, NEW], next.files);
      const written = await look(place, [work, NEW], owner, name);
      if (written.is !== 'ours' || written.hash !== next.hash) throw new CopyProblem("The copy isn't what was written.", written.is === 'edited' && written.busy);
    }
    if (old) {
      await move(place.at([name]), place.at([work, OLD]));
      const moved = await look(place, [work, OLD], owner, name).catch((): Found => ({ is: 'edited' }));
      if (moved.is !== 'ours' || moved.hash !== old.hash) {
        await putBack(place, name, work);
        throw new Edited(moved.is === 'edited' && moved.busy === true);
      }
    }
    if (next) {
      try {
        await move(place.at([work, NEW]), place.at([name]));
      } catch (err) {
        if (old) await putBack(place, name, work);
        throw err;
      }
    }
    if (old) await drop(place, [work, OLD], old.files);
  } finally {
    // What was made ready but not used, when it failed. Anything left is looked at again on the next run (tidyUp).
    if (next) await drop(place, [work, NEW], next.files).catch(() => undefined);
    await rmdir(place.at([work])).catch(() => undefined);
  }
}

async function putBack(place: Place, name: string, work: string): Promise<void> {
  try {
    await move(place.at([work, OLD]), place.at([name]));
  } catch (err) {
    throw new CopyProblem(`It couldn't be put back. It is in ${join(place.dir, work, OLD)}. ${MAY_HOLD}`, isBusy(err));
  }
}

/**
 * Clears what a run that was cut off left in one work folder. The copy it had moved out of the way goes back to its
 * place when that is free, whatever is in it: the user may have changed it. When it isn't free, only one that is ours,
 * whole and unchanged, is deleted. Throws a `CopyProblem` when anything is left.
 */
async function tidyUp(place: Place, work: string, name: string | null, owner: string): Promise<void> {
  // Not a link either.
  if (!(await statOf(join(place.dir, work)))?.isDirectory()) return;
  const where = join(place.dir, work);
  const old = await look(place, [work, OLD], owner, name);
  if (old.is !== 'nothing') {
    if (name !== null && (await statOf(join(place.dir, name))) === null) await putBack(place, name, work);
    else if (old.is === 'ours') await drop(place, [work, OLD], old.files);
    else throw new CopyProblem(`An earlier copy is left in ${join(where, OLD)}. ${MAY_HOLD}`, old.is === 'edited' && old.busy);
  }
  const made = await look(place, [work, NEW], owner, name);
  if (made.is === 'ours') await drop(place, [work, NEW], made.files);
  const left = await readdir(place.at([work]));
  if (left.length === 0) await rmdir(place.at([work]));
  else throw new CopyProblem(left.length === 1 && left[0] === NEW ? `A copy that was cut off is left in ${where}. You can delete that folder.` : `Something is left in ${where}. ${MAY_HOLD}`);
}

/** Writes `files` to a new folder. */
export async function write(place: Place, inside: string[], files: SkillFile[]): Promise<void> {
  await mkdir(place.at(inside));
  for (const folder of foldersOf(files).reverse()) await mkdir(place.at([...inside, ...folder.split('/')]));
  for (const file of files) await writeFile(place.at([...inside, ...file.path.split('/')]), file.bytes, { flag: 'wx', mode: file.executable ? 0o755 : 0o644 });
}

/** Deletes `files`, and the folders they were in once empty. A file that isn't among them stays, and so does its folder. */
export async function drop(place: Place, inside: string[], files: SkillFile[]): Promise<void> {
  const gone = (err: NodeJS.ErrnoException): void => {
    if (err.code !== 'ENOENT') throw err;
  };
  // SKILL.md first: with any other gone before it, a run cut off here could leave Claude Code half a skill. The marker
  // last, so what is left is still known as ours.
  const turnOf = (path: string): number => (path === 'SKILL.md' ? 0 : path === COPY_MARKER ? 2 : 1);
  const inOrder = [...files].sort((a, b) => turnOf(a.path) - turnOf(b.path));
  for (const file of inOrder) await retried(() => unlink(place.at([...inside, ...file.path.split('/')]))).catch(gone);
  for (const folder of foldersOf(files)) await rmdir(place.at([...inside, ...folder.split('/')])).catch(gone);
  await rmdir(place.at(inside)).catch(gone);
}

/** Every folder in the paths of `files`, the deepest first. */
function foldersOf(files: SkillFile[]): string[] {
  const folders = new Set<string>();
  for (const { path } of files) for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) folders.add(path.slice(0, at));
  return [...folders].sort((a, b) => b.split('/').length - a.split('/').length);
}

/** Tries a few more times when Windows says something has a file open. */
export async function retried(act: () => Promise<void>): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      return await act();
    } catch (err) {
      if (tries === TRIES || !isInUse(err)) throw err;
      await new Promise((done) => setTimeout(done, 50 * tries));
    }
  }
}

/**
 * Renames, only to where nothing is: whatever appeared there meanwhile is somebody's. Renaming alone doesn't keep to
 * that, as on Windows a folder takes the place of a plain file, and elsewhere of an empty folder. So it is looked at
 * just before each try; between that look and the rename there is no lock, only no time to speak of.
 */
export function move(from: string, to: string): Promise<void> {
  return retried(() => {
    if (lstatSync(to, { throwIfNoEntry: false }) !== undefined) throw new CopyProblem('Something else was put there meanwhile.');
    return rename(from, to);
  });
}

/**
 * Moves what the user has at `name` in place of a copy, whole and unread, to `<data folder>/library/replaced/<name>-<date>`
 * (numbered when that is taken) and gives that path. Only a rename: when it can't be done the folder stays as it is.
 * False when there is nothing of theirs there. Only on the user's click.
 */
export function moveOwnCopy(i: { name: string; claudeSkillsDir: string; owner: string; dataDir: string; now?: Date }): Promise<string | false> {
  return inTurn(i.claudeSkillsDir, async () => {
    if (!SKILL_NAME.test(i.name)) throw new CopyProblem("That isn't a skill's name.");
    const place = new Place(i.claudeSkillsDir);
    if (!(await place.hasClaude()) || !(await place.exists())) return false;
    const found = await look(place, [i.name], i.owner);
    if (found.is === 'nothing' || found.is === 'ours') return false;
    if (!(await isFolder(join(place.dir, i.name), 'Your copy is a link, so OtherBench leaves it alone.'))) return false;
    const from = place.at([i.name]);
    const to = await freePlace(i.dataDir, i.name, i.now);
    try {
      await move(from, to);
    } catch (err) {
      throw (err as NodeJS.ErrnoException).code === 'EXDEV' ? new CopyProblem(ANOTHER_DRIVE) : new CopyProblem(copyProblemText(err));
    }
    return to;
  });
}

/** Makes a folder in the data folder, if it isn't there. Throws when it, or one it is in, is a link. */
export async function dataFolder(dataDir: string, parts: string[]): Promise<void> {
  for (let n = 1; n <= parts.length; n++) {
    const path = join(dataDir, ...parts.slice(0, n));
    const there = (): Promise<boolean> => isFolder(path, `${path} is a link, so nothing is moved there.`);
    if (await there()) continue;
    await mkdir(path).catch(async (err: NodeJS.ErrnoException) => {
      // Another OtherBench may have just made it; what is there is looked at like any other.
      if (err.code !== 'EEXIST' || !(await there())) throw err;
    });
  }
}

/** A path in `library/replaced` where nothing is, for something of this name moved out of the way today. `ending` is a file's. */
export async function freePlace(dataDir: string, skill: string, now = new Date(), ending = ''): Promise<string> {
  const parts = ['library', 'replaced'];
  const name = `${skill}-${now.toISOString().slice(0, 10)}`;
  await dataFolder(dataDir, parts);
  for (let n = 1; ; n++) {
    const path = join(dataDir, ...parts, `${name}${n === 1 ? '' : `-${n}`}${ending}`);
    if ((await statOf(path)) === null) return path;
  }
}

/** A failure in words: our own, or the system's code without its paths. */
export function copyProblemText(err: unknown): string {
  if (err instanceof CopyProblem) return err.message;
  const code = (err as NodeJS.ErrnoException)?.code ?? 'error';
  return isInUse(err) ? `A file in it is in use, or can't be changed (${code}).` : `It couldn't be done (${code}).`;
}
