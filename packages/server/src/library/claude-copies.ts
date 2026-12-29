import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { containPath } from '@otherbench/core/domain/paths.js';
import { isSecretSkillPath, parseSkill, SKILL_NAME, type Skill } from '@otherbench/core/domain/skills.js';
import { hashSkillFiles, readSkillFolder, type SkillFile } from './skills.js';

/** In each copy, `{ "hash": ..., "by": ... }`: of its other files, and which OtherBench made it. */
export const COPY_MARKER = '.otherbench-copy.json';

/**
 * What Claude Code has of a library skill. 'copied': OtherBench's copy. 'own-copy': a folder of that name OtherBench
 * didn't make. 'from-plugin': an installed plugin's, so no copy is made. 'edited': a copy that was changed since, or
 * can't be told to be unchanged. 'off': nothing; `CopiesInput.problem` was told why when that isn't plain.
 */
export type CopyState = 'copied' | 'own-copy' | 'from-plugin' | 'edited' | 'off';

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
  /** Asked before each skill. */
  stopped?: () => boolean;
}

/** Why something wasn't done, in words for the Skills page. */
export class CopyProblem extends Error {}

/** What is at a skill's name in a `skills` folder. */
type Found = { is: 'nothing' } | { is: 'theirs' } | { is: 'edited' } | Ours;
/** Our own copy, unchanged. `files` has its marker too. */
interface Ours {
  is: 'ours';
  hash: string;
  files: SkillFile[];
}

const ANOTHER_DRIVE = "It is on another drive than OtherBench's data folder, so it can't be moved there. Move it out of the way yourself.";
const TRIES = 5;

/** The last run in each `skills` folder: one at a time in each. */
const running = new Map<string, Promise<unknown>>();
async function inTurn<T>(dir: string, act: () => Promise<T>): Promise<T> {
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
  const problem = (name: string | null, err: unknown): void => i.problem?.(name, copyProblemText(err));
  const place = new Place(i.claudeSkillsDir);
  let there: boolean;
  try {
    if (!(await place.hasClaude())) return states;
    there = await place.exists();
    if (there) await tidyUp(place, i.owner, problem);
  } catch (err) {
    problem(null, err);
    return states;
  }
  const wanted = new Set(i.library.filter((skill) => !i.pluginSkillNames.has(skill.name)).map((skill) => skill.name));
  try {
    for (const name of there ? await readdir(place.dir) : []) {
      if (i.stopped?.()) return states;
      if (!SKILL_NAME.test(name) || wanted.has(name) || (i.unreadable?.has(name) && !i.pluginSkillNames.has(name))) continue;
      try {
        const found = await look(place, [name], i.owner);
        if (found.is === 'ours') await swap(place, name, i.owner, found, null);
      } catch (err) {
        problem(name, err);
      }
    }
  } catch (err) {
    problem(null, err);
    return states;
  }
  for (const skill of i.library) {
    if (i.stopped?.()) return states;
    if (!wanted.has(skill.name)) continue;
    try {
      if (!SKILL_NAME.test(skill.name)) continue;
      const found = there ? await look(place, [skill.name], i.owner) : ({ is: 'nothing' } as const);
      if (found.is === 'theirs' || found.is === 'edited') {
        states.set(skill.name, found.is === 'theirs' ? 'own-copy' : 'edited');
        continue;
      }
      if (found.is === 'nothing' && i.mayAdd && !i.mayAdd.has(skill.name)) continue;
      // Stays so when the update fails: the older copy is still there.
      if (found.is === 'ours') states.set(skill.name, 'copied');
      const files = await filesOf(skill);
      const hash = hashSkillFiles(files);
      if (found.is === 'ours' && found.hash === hash) continue;
      if (!there) {
        await place.make();
        there = true;
      }
      const marker: SkillFile = { path: COPY_MARKER, bytes: Buffer.from(`${JSON.stringify({ hash, by: i.owner })}\n`), executable: false };
      await swap(place, skill.name, i.owner, found.is === 'ours' ? found : null, { is: 'ours', hash, files: [...files, marker] });
      states.set(skill.name, 'copied');
    } catch (err) {
      if (err instanceof Edited) states.set(skill.name, 'edited');
      else problem(skill.name, err);
    }
  }
  return states;
}

/** The files of a library skill that are copied: no secret, and no marker (a skill imported from a copy has one). Refused when they aren't the ones the library listed. */
async function filesOf(skill: Skill): Promise<SkillFile[]> {
  const read = await readSkillFolder(resolve(skill.folder, '..', '..', '..'), [basename(dirname(dirname(skill.folder))), basename(dirname(skill.folder)), basename(skill.folder)]);
  if ('problem' in read) throw new CopyProblem(read.problem);
  if (hashSkillFiles(read.files) !== skill.hash) throw new CopyProblem('The skill changed while it was being copied.');
  return read.files.filter((file) => !isMarker(file.path) && !isSecretSkillPath(file.path));
}

const isMarker = (path: string): boolean => path.toLowerCase() === COPY_MARKER;

/** The copy was changed at the very moment it was to be replaced, and has been put back. */
class Edited extends CopyProblem {
  constructor() {
    super('It was changed just now, so it was left as it is.');
  }
}

/** One `skills` folder, and the paths in it. */
class Place {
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
    // Another OtherBench may have just made it.
    await mkdir(this.dir).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
    this.at([]);
  }

  /** The full path of something in it, checked anew each time: throws when a link anywhere on the way leads elsewhere. */
  at(inside: string[]): string {
    const path = join(this.base, this.name, ...inside);
    try {
      if (containPath(this.base, path) === join(containPath(this.base, '.'), this.name, ...inside)) return path;
    } catch {
      // Out of the Claude folder: refused below.
    }
    throw new CopyProblem('There is a link on the way to it, so OtherBench leaves it alone.');
  }
}

async function statOf(path: string): Promise<Stats | null> {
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
  if ('problem' in read) return { is: 'edited' };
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
const NEW = 'new';
const OLD = 'old';

/**
 * Takes our copy `old` away (null: there is none), and puts `next` in its place (null: nothing). The old one is first
 * renamed out of the way and looked at once more there, where no editor finds it: changed after all, it goes back.
 */
async function swap(place: Place, name: string, owner: string, old: Ours | null, next: Ours | null): Promise<void> {
  const work = basename(await mkdtemp(place.at([workPrefix(owner)])));
  try {
    if (next) {
      await write(place, [work, NEW], next.files);
      const written = await look(place, [work, NEW], owner, name);
      if (written.is !== 'ours' || written.hash !== next.hash) throw new CopyProblem("The copy isn't what was written.");
    }
    if (old) {
      await move(place.at([name]), place.at([work, OLD]));
      const moved = await look(place, [work, OLD], owner, name).catch((): Found => ({ is: 'edited' }));
      if (moved.is !== 'ours' || moved.hash !== old.hash) {
        await putBack(place, name, work);
        throw new Edited();
      }
    }
    if (next) {
      try {
        // Only where nothing is: whatever appeared there meanwhile is somebody's.
        if ((await statOf(place.at([name]))) !== null) throw new CopyProblem('Something else was put there meanwhile.');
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
    if ((await statOf(place.at([name]))) !== null) throw new Error('taken');
    await move(place.at([work, OLD]), place.at([name]));
  } catch {
    throw new CopyProblem(`It couldn't be put back. It is in ${join(place.dir, work, OLD)}.`);
  }
}

/** Clears what a run that was cut off left: only copies of ours that are whole, and folders that are empty. */
async function tidyUp(place: Place, owner: string, problem: (name: null, err: unknown) => void): Promise<void> {
  for (const work of await readdir(place.dir)) {
    if (!work.startsWith(workPrefix(owner))) continue;
    try {
      if (!(await statOf(place.at([work])))?.isDirectory()) continue;
      for (const part of [NEW, OLD]) {
        const found = await look(place, [work, part], owner, null);
        if (found.is === 'ours') await drop(place, [work, part], found.files);
      }
      await rmdir(place.at([work]));
    } catch {
      problem(null, new CopyProblem(`A copy that was cut off is left in ${join(place.dir, work)}. You can delete that folder.`));
    }
  }
}

async function write(place: Place, inside: string[], files: SkillFile[]): Promise<void> {
  await mkdir(place.at(inside));
  for (const folder of foldersOf(files).reverse()) await mkdir(place.at([...inside, ...folder.split('/')]));
  for (const file of files) await writeFile(place.at([...inside, ...file.path.split('/')]), file.bytes, { flag: 'wx', mode: file.executable ? 0o755 : 0o644 });
}

/** Deletes `files`, and the folders they were in once empty. A file that isn't among them stays, and so does its folder. */
async function drop(place: Place, inside: string[], files: SkillFile[]): Promise<void> {
  const gone = (err: NodeJS.ErrnoException): void => {
    if (err.code !== 'ENOENT') throw err;
  };
  for (const file of files) await unlink(place.at([...inside, ...file.path.split('/')])).catch(gone);
  for (const folder of foldersOf(files)) await rmdir(place.at([...inside, ...folder.split('/')])).catch(gone);
  await rmdir(place.at(inside)).catch(gone);
}

/** Every folder in the paths of `files`, the deepest first. */
function foldersOf(files: SkillFile[]): string[] {
  const folders = new Set<string>();
  for (const { path } of files) for (let at = path.lastIndexOf('/'); at > 0; at = path.lastIndexOf('/', at - 1)) folders.add(path.slice(0, at));
  return [...folders].sort((a, b) => b.split('/').length - a.split('/').length);
}

/** Renames, trying a few more times when Windows says something has it open (a virus scanner, an editor). */
async function move(from: string, to: string): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      if (tries === TRIES || !['EPERM', 'EACCES', 'EBUSY'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
      await new Promise((done) => setTimeout(done, 50 * tries));
    }
  }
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
    const to = await freePlace(i.dataDir, `${i.name}-${(i.now ?? new Date()).toISOString().slice(0, 10)}`);
    try {
      await move(from, to);
    } catch (err) {
      throw (err as NodeJS.ErrnoException).code === 'EXDEV' ? new CopyProblem(ANOTHER_DRIVE) : new CopyProblem(copyProblemText(err));
    }
    return to;
  });
}

/** A path in `library/replaced` where nothing is. */
async function freePlace(dataDir: string, name: string): Promise<string> {
  const parts = ['library', 'replaced'];
  for (let n = 1; n <= parts.length; n++) {
    const path = join(dataDir, ...parts.slice(0, n));
    if (!(await isFolder(path, `${path} is a link, so nothing is moved there.`))) await mkdir(path);
  }
  for (let n = 1; ; n++) {
    const path = join(dataDir, ...parts, n === 1 ? name : `${name}-${n}`);
    if ((await statOf(path)) === null) return path;
  }
}

/** A failure in words: our own, or the system's code without its paths. */
export function copyProblemText(err: unknown): string {
  if (err instanceof CopyProblem) return err.message;
  const code = (err as NodeJS.ErrnoException)?.code ?? 'error';
  return ['EPERM', 'EACCES', 'EBUSY'].includes(code) ? `A file in it is in use, or can't be changed (${code}).` : `It couldn't be done (${code}).`;
}
