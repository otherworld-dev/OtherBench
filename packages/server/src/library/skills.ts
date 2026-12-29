import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, opendir, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { cardLine } from '@otherbench/core/domain/card-text.js';
import { claudeSkillText, isNotForClaude, isSkillFile } from '@otherbench/core/domain/claude-skill.js';
import { containPath } from '@otherbench/core/domain/paths.js';
import { isSecretSkillPath, parseSkill, SKILL_NAME, type Skill, type SkillLibrary, type SkillList } from '@otherbench/core/domain/skills.js';
import type { ProjectTrust } from './trust.js';

const MB = 1024 * 1024;
/** What is looked through at most, so a huge folder can't hold up a reply. Entries are files and folders. */
export const SKILL_LIMITS = { entries: 1000, depth: 8, fileBytes: MB, bytes: 20 * MB, libraryEntries: 5000, libraryBytes: 100 * MB } as const;
/** A file changed this recently may change again without its times moving on (a coarse clock), so what was read of it isn't kept. */
const SETTLE_MS = 3000;
/** How many of a library's files are open at once. */
export const READS_AT_ONCE = 12;
/** How many libraries' reads are kept. */
const MAX_CACHED = 50;

/** Something in a library folder, by its path from there with forward slashes. */
export interface Entry {
  path: string;
  kind: 'file' | 'folder' | 'link' | 'other';
  stat: BigIntStats;
  /** Where a link points, as written; it is never followed. */
  target?: string;
}

/** One thing directly in a library folder, looked at but not read. */
export interface Seen {
  name: string;
  entries: Entry[];
  /** Why nothing of it may be read. */
  problem: string | null;
}

export interface Read {
  hash: string;
  /** What its SKILL.md says; null when it has none. */
  parsed: ReturnType<typeof parseSkill> | null;
  /** What Claude Code's copy goes without. */
  leftOutForClaude: string[];
}
type Cache = Map<string, { stamp: string; read: Read }>;

/** Nothing can be told about a folder that can't be looked through whole. */
class NotAllSeen extends Error {
  /** `whole`: the library's own limit, not one skill's. */
  constructor(message: string, readonly whole = false) {
    super(message);
  }
}
/** Why a file can't be read, in words for the Skills page. */
export class ReadProblem extends Error {}

interface Scan {
  folder: string;
  skills: Skill[];
  problems: SkillList['problems'];
  /** Of everything in the folder, or null when it couldn't all be looked at. */
  hash: string | null;
  /** The instructions of the skill asked for, from the same read as its hash. */
  body: string | null;
}

/**
 * The skills on this machine (`<data folder>/library/skills`) and in a project (`.agents/skills`), as they are now.
 * Every call looks at every file's size and times; only what changed is read again.
 *
 * A link anywhere in a skill, or on the way to the library, is a problem and nothing behind it is read. A second name
 * for a file (a hard link) is one too, as for the file tools: it could be a secret from elsewhere.
 */
export function createSkillLibrary(i: { dataDir: string; trust: ProjectTrust; now?: () => number }): SkillLibrary {
  const now = i.now ?? Date.now;
  const caches = new Map<string, Cache>();

  /** One look at a library. Only the reads it still used are kept, and the libraries looked at longest ago go first. */
  const scan = async (level: Skill['level'], base: string, parts: string[], fresh: string | null): Promise<Scan> => {
    const folder = join(base, ...parts);
    const before = caches.get(folder) ?? new Map<string, never>();
    const after: Cache = new Map();
    const result = await scanLibrary({ level, base, parts, fresh, before, after, now });
    caches.delete(folder);
    if (after.size > 0) caches.set(folder, after);
    if (caches.size > MAX_CACHED) caches.delete(caches.keys().next().value!);
    return result;
  };
  const machine = (fresh: string | null = null): Promise<Scan> => scan('machine', i.dataDir, ['library', 'skills'], fresh);
  const projectOf = async (root: string | null, fresh: string | null = null): Promise<{ scan: Scan; allowed: boolean } | null> => {
    if (root === null) return null;
    const found = await scan('project', root, ['.agents', 'skills'], fresh);
    return { scan: found, allowed: found.hash !== null && i.trust.allowed(found.folder, found.hash) };
  };

  return {
    async list(workspaceRoot) {
      const [project, own] = await Promise.all([projectOf(workspaceRoot), machine()]);
      const first = project?.allowed ? project.scan.skills : [];
      const taken = new Set(first.map((skill) => skill.name));
      const waiting = project && !project.allowed && project.scan.hash !== null && project.scan.skills.length > 0 ? { folder: project.scan.folder, names: project.scan.skills.map((skill) => skill.name), hash: project.scan.hash } : null;
      return {
        skills: [...first, ...own.skills.filter((skill) => !taken.has(skill.name))],
        notAllowed: waiting,
        problems: [...(project?.scan.problems ?? []), ...own.problems],
      };
    },
    async find(workspaceRoot, name) {
      const plain = name.slice(name.indexOf(':') + 1);
      if (!SKILL_NAME.test(plain)) return null;
      const from = (found: Scan): { skill: Skill; body: string } | null => {
        const skill = found.skills.find((s) => s.name === plain);
        return skill && found.body !== null ? { skill, body: found.body } : null;
      };
      const project = await projectOf(workspaceRoot, plain);
      return (project?.allowed ? from(project.scan) : null) ?? from(await machine(plain));
    },
  };
}

interface ScanInput {
  level: Skill['level'];
  base: string;
  /** The library folder's names below `base`; none of them may be a link. */
  parts: string[];
  /** The skill to read whatever the cache holds, and whose instructions are wanted. */
  fresh: string | null;
  before: Cache;
  after: Cache;
  now: () => number;
}

async function scanLibrary(i: ScanInput): Promise<Scan> {
  const folder = join(i.base, ...i.parts);
  const result: Scan = { folder, skills: [], problems: [], hash: null, body: null };
  try {
    if (!(await isThere(i.base, i.parts))) return result;
    const started = i.now();
    const { seen, missed, problem } = await lookThrough(folder);
    // Worked out once. If the base is moved or made a link meanwhile, its files no longer resolve to here and are refused.
    const at: ReadFrom = { base: i.base, real: containPath(i.base, '.'), parts: i.parts, turn: turns(READS_AT_ONCE) };
    let bytes = 0;
    const reads = await Promise.all(
      seen.map(async (item): Promise<Read | string> => {
        // Up to the first wait this runs item by item, so what is over the limit is always the last of them.
        if (item.problem !== null) return item.problem;
        bytes += sizeOf(item);
        if (bytes > SKILL_LIMITS.libraryBytes) return `The library is over ${SKILL_LIMITS.libraryBytes / MB} MB, so this wasn't read.`;
        const stamp = stampOf(item.entries, true);
        const kept = item.name === i.fresh ? undefined : i.before.get(item.name);
        try {
          const read = kept?.stamp === stamp ? kept.read : await readItem(at, item);
          const keep: Read = read.parsed && 'body' in read.parsed ? { ...read, parsed: { ...read.parsed, body: '' } } : read;
          if (settled(item.entries, started)) i.after.set(item.name, { stamp, read: keep });
          return read;
        } catch (err) {
          return err instanceof ReadProblem ? err.message : "It couldn't be read.";
        }
      })
    );
    const lines: string[] = [];
    for (const [n, item] of seen.entries()) {
      const read = reads[n]!;
      // What wasn't read still counts by its sizes and times, so a change to it is a change to the library.
      lines.push(JSON.stringify(typeof read === 'string' ? ['seen', item.name, stampOf(item.entries, false)] : ['read', item.name, read.hash]));
      // A loose file, or a hidden folder such as .git, isn't meant as a skill.
      if (item.entries[0]!.kind === 'file' || item.name.startsWith('.')) continue;
      const path = join(folder, item.name);
      const skill = typeof read === 'string' ? { problem: read } : skillOf(item.name, read);
      if ('problem' in skill) {
        result.problems.push({ folder: path, problem: skill.problem });
        continue;
      }
      result.skills.push({ name: skill.name, description: skill.description, license: skill.license, level: i.level, folder: path, hash: (read as Read).hash, ...leftOutField((read as Read).leftOutForClaude) });
      if (item.name === i.fresh) result.body = skill.body;
    }
    // One that couldn't even be looked at once isn't among `seen`.
    for (const { name, problem: why } of missed) if (!name.startsWith('.') && !seen.some((item) => item.name === name)) result.problems.push({ folder: join(folder, name), problem: why });
    if (missed.length === 0 && problem === null) result.hash = sha256(lines.join('\n'));
    else if (i.level === 'project') {
      // Nobody can allow what can't be told apart from its next version.
      result.skills = [];
      const [first] = missed;
      const why = first ? ` ${JSON.stringify(cardLine(first.name, 100))}: ${first.problem}` : '';
      result.problems.push({ folder, problem: problem ?? `Some of this folder can't be looked through, so none of the project's skills are offered.${why}` });
    } else if (problem !== null) result.problems.push({ folder, problem });
  } catch (err) {
    return { folder, skills: [], problems: [{ folder, problem: err instanceof ReadProblem ? err.message : "This folder couldn't be read." }], hash: null, body: null };
  }
  return result;
}

/** False when there is no such folder. Throws a `ReadProblem` when one of `parts` is a link or not a folder. */
export async function isThere(base: string, parts: string[]): Promise<boolean> {
  let path = base;
  for (const part of parts) {
    path = join(path, part);
    try {
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) throw new ReadProblem('This folder is a link, or is inside one, so nothing in it is read.');
      if (!stat.isDirectory()) throw new ReadProblem('This should be a folder.');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw err;
    }
  }
  return true;
}

/**
 * Everything directly in the library folder, by name, each looked through to the bottom. `missed` are those that
 * couldn't be and why, and `problem` says why when it is the library itself and not one skill.
 */
export async function lookThrough(folder: string): Promise<{ seen: Seen[]; missed: { name: string; problem: string }[]; problem: string | null }> {
  const seen: Seen[] = [];
  const tooMany = `There are over ${SKILL_LIMITS.libraryEntries.toLocaleString('en-GB')} files here, too many to look through.`;
  let left: number = SKILL_LIMITS.libraryEntries;
  const missed: { name: string; problem: string }[] = [];
  const names = await namesIn(folder, left);
  if (names === null) return { seen, missed, problem: tooMany };
  for (const name of names) {
    let looked: { item: Seen; all: boolean };
    try {
      looked = await lookInto(folder, name, left);
    } catch (err) {
      if (err instanceof NotAllSeen) return { seen, missed, problem: tooMany };
      throw err;
    }
    const { item, all } = looked;
    if (!all) missed.push({ name, problem: item.problem! });
    if (item.entries.length === 0) continue;
    seen.push(item);
    left -= item.entries.length;
  }
  return { seen, missed, problem: null };
}

/**
 * One thing in `folder`, looked through to the bottom. What `leaveOut` says of a path in it isn't even looked at, but
 * named in `leftOut`. Not `all`: something in it couldn't be looked at, and its
 * `problem` says why. Throws a `NotAllSeen` when it is `left`, what the library may still hold, that was passed.
 */
async function lookInto(folder: string, name: string, left: number, leaveOut: (path: string) => boolean = () => false): Promise<{ item: Seen; all: boolean; leftOut: string[] }> {
  const entries: Entry[] = [];
  const leftOut: string[] = [];
  const wanted = (path: string): boolean => {
    const inside = path.slice(name.length + 1);
    if (!leaveOut(inside)) return true;
    leftOut.push(inside);
    return false;
  };
  let problem: string | null = null;
  let all = true;
  const room = Math.min(left, SKILL_LIMITS.entries);
  const add = async (paths: string[]): Promise<Entry[]> => {
    if (entries.length + paths.length > room) throw new NotAllSeen(`It has too many files: over ${SKILL_LIMITS.entries.toLocaleString('en-GB')}.`, room < SKILL_LIMITS.entries);
    const found = await Promise.all(paths.map((path) => look(folder, path)));
    entries.push(...found);
    for (const entry of found) problem ??= refusal(entry);
    return found;
  };
  try {
    let level = (await add([name])).filter((entry) => entry.kind === 'folder');
    for (let depth = 0; level.length > 0; depth++) {
      if (depth > SKILL_LIMITS.depth) throw new NotAllSeen(`Its folders go too deep: over ${SKILL_LIMITS.depth}.`);
      const next: Entry[] = [];
      for (const dir of level) {
        const inside = await namesIn(join(folder, dir.path), room - entries.length);
        if (inside === null) throw new NotAllSeen(`It has too many files: over ${SKILL_LIMITS.entries.toLocaleString('en-GB')}.`, room < SKILL_LIMITS.entries);
        next.push(...(await add(inside.map((child) => `${dir.path}/${child}`).filter(wanted))).filter((entry) => entry.kind === 'folder'));
      }
      level = next;
    }
  } catch (err) {
    if (err instanceof NotAllSeen && err.whole) throw err;
    problem = err instanceof NotAllSeen ? err.message : "Some of it couldn't be looked at.";
    all = false;
  }
  entries.sort((a, b) => order(a.path, b.path));
  const item: Seen = { name, entries, problem };
  if (problem === null && sizeOf(item) > SKILL_LIMITS.bytes) item.problem = `It is over ${SKILL_LIMITS.bytes / MB} MB.`;
  return { item, all, leftOut };
}

/** A file of a skill, by its path in the skill's folder with forward slashes. */
export interface SkillFile {
  path: string;
  bytes: Buffer;
  executable: boolean;
}

/**
 * Every file of the one folder at `parts` below `base`, read as the library reads its skills: no link on the way or in
 * it, no second name for a file, within the limits, and each the very file that was looked at. `folders` are the
 * folders in it. `refuse` is asked of each path first: with one refused, nothing is read. What `leaveOut` names, a folder
 * with all in it, isn't looked at or read, only given in `leftOut`. A problem is in words; `busy`: something had a file of
 * it open.
 */
export async function readSkillFolder(base: string, parts: string[], refuse: (path: string) => boolean = () => false, leaveOut?: (path: string) => boolean): Promise<{ files: SkillFile[]; folders: string[]; leftOut: string[] } | { problem: string; busy?: boolean }> {
  try {
    if (!(await isThere(base, parts))) return { problem: 'It is gone.' };
    const outer = parts.slice(0, -1);
    const name = parts.at(-1)!;
    const { item, leftOut } = await lookInto(join(base, ...outer), name, SKILL_LIMITS.entries, leaveOut);
    if (item.problem !== null) return { problem: item.problem };
    const inside = item.entries.filter((entry) => entry.path !== name).map((entry) => ({ ...entry, inside: entry.path.slice(name.length + 1) }));
    const refused = inside.find((entry) => refuse(entry.inside));
    if (refused) return { problem: `${cardLine(refused.inside, 200)} may hold a secret.` };
    const from: ReadFrom = { base, real: containPath(base, '.'), parts: outer, turn: turns(READS_AT_ONCE) };
    const files = await Promise.all(
      inside
        .filter((entry) => entry.kind === 'file')
        .map((entry) => from.turn(async () => ({ path: entry.inside, bytes: await readFileOf(from, [...outer, ...entry.path.split('/')], entry.stat), executable: (entry.stat.mode & 0o111n) !== 0n })))
    );
    return { files, folders: inside.filter((entry) => entry.kind === 'folder').map((entry) => entry.inside), leftOut };
  } catch (err) {
    return { problem: err instanceof ReadProblem ? err.message : "It couldn't be read.", busy: isInUse(err) };
  }
}

/** Whether a file system error is Windows' for a file something has open (a virus scanner, an editor); it can also be one that may not be changed. */
export const isInUse = (err: unknown): boolean => ['EPERM', 'EACCES', 'EBUSY'].includes((err as NodeJS.ErrnoException)?.code ?? '');

/** `Skill.hash` of these files, in any order. */
export function hashSkillFiles(files: readonly Pick<SkillFile, 'path' | 'bytes'>[]): string {
  return sha256([...files].sort((a, b) => order(a.path, b.path)).map((file) => fileLine(file.path, file.bytes)).join('\n'));
}
const fileLine = (path: string, bytes: Buffer): string => JSON.stringify([path, sha256(bytes)]);

/** A skill's file as Claude Code's copy has it, null for one it doesn't get; `leftOut` names what is missing. */
export function fileForClaude(file: Pick<SkillFile, 'path' | 'bytes'>): { bytes: Buffer | null; leftOut: string[] } {
  if (isNotForClaude(file.path)) return { bytes: null, leftOut: [cardLine(file.path, 200)] };
  if (!isSkillFile(file.path)) return { bytes: file.bytes, leftOut: [] };
  const was = file.bytes.toString('utf8');
  const { text, leftOut } = claudeSkillText(was);
  return { bytes: text === was ? file.bytes : Buffer.from(text), leftOut };
}

/** What Claude Code's copy of these files goes without: header lines first, then files. A secret is never copied, and not named here. */
export function leftOutForClaude(files: readonly Pick<SkillFile, 'path' | 'bytes'>[]): string[] {
  const all = [...files].filter((file) => !isSecretSkillPath(file.path)).sort((a, b) => order(a.path, b.path)).map(fileForClaude);
  return [...new Set([...all.filter((one) => one.bytes !== null), ...all.filter((one) => one.bytes === null)].flatMap((one) => one.leftOut))];
}
/** For a skill's description: nothing when nothing is left out. */
export const leftOutField = (leftOut: string[]): { leftOutForClaude?: string[] } => (leftOut.length === 0 ? {} : { leftOutForClaude: leftOut });

/** The names in a folder, sorted, or null when there are more than `max`: it isn't listed to the end. */
export async function namesIn(folder: string, max: number): Promise<string[] | null> {
  const names: string[] = [];
  for await (const entry of await opendir(folder)) {
    if (names.length >= max) return null;
    names.push(entry.name);
  }
  return names.sort(order);
}

async function look(folder: string, path: string): Promise<Entry> {
  const full = join(folder, path);
  const stat = await lstat(full, { bigint: true });
  if (stat.isSymbolicLink()) return { path, kind: 'link', stat, target: await readlink(full) };
  return { path, kind: stat.isFile() ? 'file' : stat.isDirectory() ? 'folder' : 'other', stat };
}

/** Why a skill with this in it isn't read at all, or null. */
function refusal(entry: Entry): string | null {
  const path = cardLine(entry.path, 200);
  if (entry.kind === 'link') return `${path} is a link, so nothing here is read.`;
  if (entry.kind === 'other') return `${path} isn't an ordinary file.`;
  if (entry.kind === 'folder') return null;
  if (entry.stat.nlink > 1n) return `${path} is a second name for a file kept elsewhere (a hard link).`;
  return entry.stat.size > BigInt(SKILL_LIMITS.fileBytes) ? `${path} is over 1 MB.` : null;
}

/** Where one scan reads from. */
export interface ReadFrom {
  base: string;
  /** `base` with links resolved. */
  real: string;
  parts: string[];
  /** Runs a read when it is its turn, so only so many files are open and in memory. */
  turn: <T>(run: () => Promise<T>) => Promise<T>;
}

/** Runs at most `max` at once, the rest in the order they came. */
export function turns(max: number): ReadFrom['turn'] {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (run) => {
    if (running >= max) await new Promise<void>((go) => waiting.push(go));
    else running++;
    try {
      return await run();
    } finally {
      // The place goes straight to the next one waiting.
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

/** Reads every file of one item for its hash, and what its SKILL.md says. `take` is given each file's bytes, by its path in the item (a loose file's is its name). */
export async function readItem(from: ReadFrom, item: Seen, take?: (path: string, bytes: Buffer) => void): Promise<Read> {
  let parsed: Read['parsed'] = null;
  const forClaude: Pick<SkillFile, 'path' | 'bytes'>[] = [];
  // The item's own name is left out of the hash, which is of what is in the folder.
  const inside = item.entries[0]!.kind === 'file' ? 0 : item.name.length + 1;
  let failed = false;
  const lines = await Promise.all(
    item.entries
      .filter((entry) => entry.kind === 'file')
      .map((entry) =>
        from.turn(async () => {
          // One that can't be read refuses the whole item, so the rest needn't be.
          if (failed) return '';
          try {
            const bytes = await readFileOf(from, [...from.parts, ...entry.path.split('/')], entry.stat);
            const path = entry.path.slice(inside);
            if (path === 'SKILL.md') parsed = parseBytes(bytes);
            if (isSkillFile(path) || isNotForClaude(path)) forClaude.push({ path, bytes });
            take?.(path, bytes);
            return fileLine(path, bytes);
          } catch (err) {
            failed = true;
            throw err;
          }
        })
      )
  );
  return { hash: sha256(lines.join('\n')), parsed, leftOutForClaude: leftOutForClaude(forClaude) };
}

/** The bytes of the very file that was looked at: a link or another file put there since is refused. */
async function readFileOf({ base, real }: ReadFrom, parts: string[], looked: BigIntStats): Promise<Buffer> {
  const path = join(base, ...parts);
  const changed = (): ReadProblem => new ReadProblem('It changed while it was being read.');
  const same = (stat: BigIntStats): boolean =>
    stat.isFile() && stat.nlink === 1n && stat.dev === looked.dev && stat.ino === looked.ino && stat.size === looked.size && stat.mtimeNs === looked.mtimeNs && stat.ctimeNs === looked.ctimeNs;
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!same(await file.stat({ bigint: true })) || containPath(base, path) !== join(real, ...parts)) throw changed();
    const bytes = Buffer.alloc(Number(looked.size));
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) throw changed();
      length += bytesRead;
    }
    if (!same(await file.stat({ bigint: true }))) throw changed();
    return bytes;
  } finally {
    await file.close();
  }
}

/** What a SKILL.md says, from its bytes. */
export function parseBytes(bytes: Buffer): ReturnType<typeof parseSkill> {
  const text = plainText(bytes);
  return text === null ? { problem: "SKILL.md isn't plain text (UTF-8)." } : parseSkill(text);
}

/** A file's bytes as text, or null when they aren't plain UTF-8. */
export function plainText(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function skillOf(folderName: string, read: Read): Exclude<NonNullable<Read['parsed']>, { problem: string }> | { problem: string } {
  if (read.parsed === null) return { problem: 'There is no SKILL.md in it.' };
  if ('problem' in read.parsed || read.parsed.name === folderName) return read.parsed;
  return { problem: `SKILL.md calls it "${read.parsed.name}", but its folder is ${JSON.stringify(cardLine(folderName, 100))}. They must be the same.` };
}

export const sizeOf = (item: Seen): number => item.entries.reduce((n, entry) => n + (entry.kind === 'file' ? Number(entry.stat.size) : 0), 0);

/** Every entry with its size and times. `ids` adds which file it is, for the cache: some file systems number files afresh on each start. */
export function stampOf(entries: Entry[], ids: boolean): string {
  return JSON.stringify(
    entries.map((e) => (e.kind === 'folder' ? [e.path, e.kind] : [e.path, e.kind, e.target ?? '', `${e.stat.size} ${e.stat.mtimeNs} ${e.stat.ctimeNs}`, ids ? `${e.stat.dev} ${e.stat.ino}` : '']))
  );
}

/** Whether every file was last changed long enough ago. Where there is no change time (FAT), the modified time stands in. */
const settled = (entries: Entry[], now: number): boolean => entries.every((e) => e.kind !== 'file' || Number(e.stat.ctimeMs > 0n ? e.stat.ctimeMs : e.stat.mtimeMs) < now - SETTLE_MS);

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
/** By code unit, so the order never depends on the machine's language. */
const order = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
