import { lstat, mkdtemp, readdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { cardLine, revealHidden } from '@otherbench/core/domain/card-text.js';
import { isLicenceFile, isTiedLicence, licenceLabel } from '@otherbench/core/domain/skill-licence.js';
import { isSecretSkillPath, MAX_SKILL_DESCRIPTION, SKILL_NAME } from '@otherbench/core/domain/skills.js';
import type { SettingsRepo } from '@otherbench/core/ports/store.js';
import { MAX_SKILL_TEXT, type ImportableSkill, type NewerSkill, type SkillImportPreview, type SkillImportResult, type SkillLeftOut, type SkillPick, type SkillView } from '@otherbench/core/types/skill-library.js';
import { isWithin } from '../shared/notes-home.js';
import { COPY_MARKER, CopyProblem, copyProblemText, dataFolder, drop, freePlace, inTurn, move, Place, statOf, write } from './claude-copies.js';
import { followLinks, localPath, type NotLocal } from './local-path.js';
import { hashSkillFiles, namesIn, parseBytes, readSkillFolder, SKILL_LIMITS, type SkillFile } from './skills.js';

/** Why a skill couldn't be looked at, imported or removed, in words for the Skills page. */
export class SkillProblem extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409 = 400) {
    super(message);
  }
}

/** Where a skill in the library was imported from: the skill's own folder there, and `Skill.hash` of what was imported. */
export interface SkillSource {
  folder: string;
  hash: string;
  /** Its licence in a few words, which may have been its plugin's and so not among its files. */
  licence: string | null;
}

/** A skill an import had moved out of the way when it was cut off, which isn't back in the library. */
export interface CutOffImport {
  name: string;
  /** Where the skill is now. */
  at: string;
  problem: string;
}

export interface SkillImport {
  previewImport(folder: string): Promise<SkillImportPreview>;
  /**
   * Imports exactly what a preview of `folder` showed. Everything is checked first: with one skill changed since, tied
   * by its licence, or in the library already without the agreement to replace it, nothing is imported.
   */
  importSkills(folder: string, picks: readonly SkillPick[]): Promise<SkillImportResult>;
  /** The skills imported from a Claude plugin of which a newer version is on this machine now. Nothing is downloaded. */
  newerVersions(): Promise<NewerSkill[]>;
  /** Moves a skill out of the library, whole, and gives where it is now. */
  removeSkill(name: string): Promise<string>;
  /**
   * Puts back what an import had moved out of the way when it was cut off (a crash between its two moves), when nothing
   * took its place and it is surely that skill; else gives it, and touches nothing. For the start, and each look at
   * the library. It never throws.
   */
  settle(): Promise<CutOffImport[]>;
  sources(): ReadonlyMap<string, SkillSource>;
  /** One skill of this machine's library as text, or null when it isn't there. */
  view(name: string): Promise<SkillView | null>;
  /** The licence of a library skill in a few words, or null: none was found. */
  licenceOf(name: string, field: string | null): Promise<string | null>;
}

const KEY = 'skillSources';
/** In the data folder's `library`, where a skill is written before it is moved into place. Nothing reads skills from here. */
const WORK = 'importing';
/** In a skill's folder there: the skill as it goes in, and what the import is about to replace. */
const NEW = 'new';
const NOTE = 'note.json';
const NOT_LOCAL: Record<NotLocal, string> = {
  'another-computer': 'That folder is on another computer, or a link leads to one. Copy it to this computer first.',
  'cannot-tell': "That folder can't be opened. You may not be allowed to read it, or the links in its path go round in a circle.",
};
const TIED = "Its licence only allows its use with Anthropic's services, so it can't be imported.";
const MAX_LICENCE_BYTES = 1024 * 1024;
/** How far above a skill its plugin is looked for. */
const PLUGIN_ABOVE = 4;

/** Kept while an import replaces a skill: enough to know the old one again and put it back. */
interface Note {
  name: string;
  /** The old one's name in `library/replaced`. */
  to: string;
  /** `Skill.hash` of the old one, and of the new. */
  had: string;
  hash: string;
}

/** A skill read from a source folder. */
interface Found {
  folder: string;
  name: string;
  description: string;
  licence: string | null;
  licenceTexts: string[];
  tied: boolean;
  hash: string;
  files: SkillFile[];
  leftOut: SkillLeftOut[];
}

/** Importing skills into this machine's library, `<data folder>/library/skills`. */
export function createSkillImport(i: { dataDir: string; settings: Pick<SettingsRepo, 'getValue' | 'setValue'>; now?: () => Date }): SkillImport {
  const library = join(i.dataDir, 'library');
  const place = new Place(library);

  // This machine only (`SettingsRepo.setValue`): a paired machine has other folders.
  const sources = (): Map<string, SkillSource> => {
    const value = i.settings.getValue(KEY);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return new Map();
    return new Map(
      Object.entries(value).flatMap(([name, source]): [string, SkillSource][] => {
        const { folder, hash, licence } = (typeof source === 'object' && source !== null ? source : {}) as Partial<Record<keyof SkillSource, unknown>>;
        return typeof folder === 'string' && typeof hash === 'string' ? [[name, { folder, hash, licence: typeof licence === 'string' ? licence : null }]] : [];
      })
    );
  };
  const remember = (name: string, source: SkillSource | null): void => {
    const all = sources();
    all.delete(name);
    if (source) all.set(name, source);
    i.settings.setValue(KEY, Object.fromEntries(all));
  };

  /** What the library has at this name. Throws a `CopyProblem` when that is a link, or a link is on the way. */
  const existingOf = async (name: string, hash: string): Promise<ImportableSkill['existing']> => {
    if ((await statOf(place.at(['skills', name]))) === null) return null;
    const read = await readSkillFolder(i.dataDir, ['library', 'skills', name]);
    const source = sources().get(name);
    const now = 'problem' in read ? null : hashSkillFiles(read.files);
    const is = now === hash ? 'same' : source === undefined ? 'not-imported' : source.hash === now ? 'as-imported' : 'edited';
    return { version: now ?? 'unreadable', is };
  };

  /** Puts a skill in the library, whole or not at all. What was there goes to `library/replaced`; the path is given. */
  const put = async (skill: Found, agreed: string | null): Promise<string | null> => {
    await dataFolder(i.dataDir, ['library', 'skills']);
    await dataFolder(i.dataDir, ['library', WORK]);
    const work = basename(await mkdtemp(place.at([WORK, `${skill.name}-`])));
    const made = [WORK, work, NEW];
    let cutOff = false;
    try {
      await write(place, made, skill.files);
      const written = await readSkillFolder(i.dataDir, ['library', ...made]);
      if ('problem' in written || hashSkillFiles(written.files) !== skill.hash) throw new CopyProblem("What was written isn't what was read. Try again.");
      const there = await existingOf(skill.name, skill.hash);
      if ((there?.version ?? null) !== agreed) throw new CopyProblem('The one in the library changed meanwhile. Look at the folder again.');
      const target = place.at(['skills', skill.name]);
      if (there === null) {
        await move(place.at(made), target);
        return null;
      }
      const to = await freePlace(i.dataDir, skill.name, i.now?.());
      const note: Note = { name: skill.name, to: basename(to), had: there.version, hash: skill.hash };
      // On the disk before anything moves.
      await writeFile(place.at([WORK, work, NOTE]), JSON.stringify(note), { flag: 'wx', flush: true });
      await move(target, to);
      try {
        await move(place.at(made), target);
      } catch (err) {
        await move(to, target).catch(() => {
          cutOff = true;
          throw new CopyProblem(`${copyProblemText(err)} The one it was to replace couldn't be put back either. It is in ${to}.`);
        });
        throw err;
      }
      return to;
    } finally {
      // With the old one not back in its place, all of it stays for the next try (`settle`).
      if (!cutOff) await clear(work, skill.files);
    }
  };

  /** Takes a work folder away: the note first, as with no note there is nothing to put back. Only what an import wrote, file by file. */
  const clear = async (work: string, files: SkillFile[]): Promise<void> => {
    try {
      await unlink(place.at([WORK, work, NOTE])).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
      });
      // Gone already when it was moved into place.
      await drop(place, [WORK, work, NEW], files);
      await rmdir(place.at([WORK, work]));
    } catch {
      // Nothing reads what is left, and the next look tries again while there is a note.
    }
  };

  const noteOf = async (work: string): Promise<Note | null> => {
    try {
      const { name, to, had, hash } = JSON.parse(await readFile(place.at([WORK, work, NOTE]), 'utf8')) as Partial<Record<keyof Note, unknown>>;
      if (typeof name !== 'string' || !SKILL_NAME.test(name) || typeof to !== 'string' || typeof had !== 'string' || typeof hash !== 'string') return null;
      // As `freePlace` names it, so never a path to elsewhere.
      return to.startsWith(`${name}-`) && /^\d{4}-\d\d-\d\d(?:-\d+)?$/.test(to.slice(name.length + 1)) ? { name, to, had, hash } : null;
    } catch {
      return null;
    }
  };

  /** Settles one work folder that has a note; gives what is still to be settled, or null. */
  const settleOne = async (work: string, note: Note): Promise<CutOffImport | null> => {
    const { name } = note;
    const at = join(library, 'replaced', note.to);
    const target = join(library, 'skills', name);
    const said = (rest: string): CutOffImport => ({ name, at, problem: `An import was cut off while it was replacing ${name}. ${rest}` });
    try {
      place.at(['skills']);
      const made = await readSkillFolder(i.dataDir, ['library', WORK, work, NEW]);
      const done = async (): Promise<null> => {
        await clear(work, 'files' in made && hashSkillFiles(made.files) === note.hash ? made.files : []);
        return null;
      };
      // Something is there: the old one that never moved, the new one, or what the user put there.
      if ((await statOf(target)) !== null) return await done();
      // The new one did take its place, and was removed since; or the old one isn't here any more.
      if ((await statOf(place.at([WORK, work, NEW]))) === null || (await statOf(at)) === null) return await done();
      const old = await readSkillFolder(i.dataDir, ['library', 'replaced', note.to]);
      if ('problem' in old || hashSkillFiles(old.files) !== note.had) {
        return said(`This is probably the ${name} you had, but OtherBench can't be sure, so it didn't put it back. To use it again, move it to ${target}`);
      }
      await move(place.at(['replaced', note.to]), place.at(['skills', name]));
      return await done();
    } catch (err) {
      return said(`This is the ${name} you had. It couldn't be put back: ${copyProblemText(err)} OtherBench tries again when this page is opened.`);
    }
  };

  /** The folder the user named, with links followed, or a `SkillProblem`. Judged by its text before the disk is touched. */
  const sourceFolder = async (folder: string): Promise<string> => {
    // Windows' "Copy as path" puts quotes round it.
    const text = folder.trim().replace(/^"(.*)"$/, '$1');
    if (text === '' || text.includes('\0') || !isAbsolute(text)) throw new SkillProblem('Give the full path of a folder.');
    const found = await followLinks(text);
    if ('not' in found) throw new SkillProblem(NOT_LOCAL[found.not]);
    const real = found.path;
    if (parse(real).root === real) throw new SkillProblem('Choose a folder, not a whole drive.');
    if (samePath(real, join(library, 'skills')) || isWithin(fold(join(library, 'skills')), fold(real))) throw new SkillProblem('That is in the library already.');
    if (isSecretSkillPath(real)) throw new SkillProblem('That folder may hold secrets, so nothing is read from it.');
    const stat = await lstat(real).catch(() => null);
    if (stat === null) throw new SkillProblem("There is no such folder, or it can't be read.", 404);
    if (!stat.isDirectory()) throw new SkillProblem("That isn't a folder.");
    return real;
  };

  return {
    async previewImport(folder) {
      const real = await sourceFolder(folder);
      const { found, problems } = await readSource(real);
      const skills: ImportableSkill[] = [];
      for (const skill of found) {
        try {
          const existing = await existingOf(skill.name, skill.hash);
          const { description, licence, licenceText, text, textCut, paths } = viewOf(skill);
          skills.push({
            ...{ name: skill.name, description, license: licence, level: 'machine', folder: skill.folder, hash: skill.hash },
            ...{ files: skill.files.length, bytes: skill.files.reduce((n, file) => n + file.bytes.length, 0), paths, text, textCut, licenceText },
            ...{ tied: skill.tied, leftOut: skill.leftOut, exists: existing !== null, existing },
          });
        } catch (err) {
          problems.push(`${skill.name}: ${copyProblemText(err)}`);
        }
      }
      return { folder: real, skills, problems };
    },

    importSkills(folder, picks) {
      return inTurn(library, async () => {
        const { found } = await readSource(await sourceFolder(folder), new Set(picks.map((pick) => pick.name)));
        const wanted: { skill: Found; agreed: string | null; same: boolean }[] = [];
        for (const { name, hash, replace } of picks) {
          const skill = found.find((one) => one.name === name);
          if (!skill || skill.hash !== hash) throw new SkillProblem(`${cardLine(name, 64)} changed since it was shown. Look at the folder again before importing.`, 409);
          if (skill.tied) throw new SkillProblem(`${name}: ${TIED}`);
          const existing = await existingOf(name, hash);
          const same = existing?.is === 'same';
          if (existing !== null && !same && replace !== existing.version) {
            throw new SkillProblem(replace === undefined ? `The library has a skill called ${name} already. Say that it may be replaced.` : `The library's ${name} changed since it was shown. Look at the folder again before replacing it.`, 409);
          }
          wanted.push({ skill, agreed: existing?.version ?? null, same });
        }
        const result: SkillImportResult = { imported: [], replaced: [], failed: [] };
        for (const { skill, agreed, same } of wanted) {
          try {
            const to = same ? null : await put(skill, agreed);
            remember(skill.name, { folder: skill.folder, hash: skill.hash, licence: licenceLabel(skill.licence, skill.licenceTexts[0] ?? null) });
            result.imported.push(skill.name);
            if (to !== null) result.replaced.push({ name: skill.name, to });
          } catch (err) {
            result.failed.push({ name: skill.name, problem: copyProblemText(err) });
          }
        }
        return result;
      });
    },

    async newerVersions() {
      const newer: NewerSkill[] = [];
      for (const [name, source] of sources()) {
        const from = pluginPath(source.folder);
        if (from === null || !SKILL_NAME.test(name)) continue;
        const now = await readSkillFolder(i.dataDir, ['library', 'skills', name]);
        // Gone from the library, or a link: nothing to update.
        if ('problem' in now) continue;
        const later = await latestIn(from);
        if (later === null || later.skill.name !== name || later.skill.hash === source.hash || later.skill.hash === hashSkillFiles(now.files)) continue;
        newer.push({ name, from: later.skill.folder, version: later.version });
      }
      return newer;
    },

    removeSkill(name) {
      return inTurn(library, async () => {
        if (!SKILL_NAME.test(name)) throw new SkillProblem("That isn't a skill's name.");
        const from = place.at(['skills', name]);
        const stat = await statOf(from);
        if (stat === null) throw new SkillProblem(`There is no skill called ${name} in the library.`, 404);
        if (!stat.isDirectory()) throw new SkillProblem("That isn't a folder, so OtherBench leaves it alone.");
        const to = await freePlace(i.dataDir, name, i.now?.());
        await move(from, to);
        remember(name, null);
        return to;
      });
    },

    settle() {
      return inTurn(library, async () => {
        const left: CutOffImport[] = [];
        // None there as a rule. When it, or the library, is a link, nothing is looked at.
        const works = await Promise.resolve().then(() => readdir(place.at([WORK]))).catch((): string[] => []);
        for (const work of works) {
          const note = await noteOf(work);
          const still = note && (await settleOne(work, note));
          if (still) left.push(still);
        }
        return left;
      });
    },

    sources,

    async view(name) {
      if (!SKILL_NAME.test(name)) return null;
      const read = await readSkillFolder(i.dataDir, ['library', 'skills', name], undefined, isLeftOut);
      if ('problem' in read) return null;
      const skill = await foundOf(join(library, 'skills', name), read);
      if (typeof skill === 'string') return null;
      return { ...viewOf(skill), licence: sources().get(name)?.licence ?? licenceLabel(skill.licence, skill.licenceTexts[0] ?? null) };
    },

    async licenceOf(name, field) {
      const known = sources().get(name)?.licence;
      if (known) return known;
      const folder = join(library, 'skills', name);
      return licenceLabel(field, (await licenceFilesIn(folder))[0] ?? null);
    },
  };
}

const fold = (path: string): string => (process.platform === 'win32' ? path.toLowerCase() : path);
const samePath = (a: string, b: string): boolean => fold(resolve(a)) === fold(resolve(b));

/** What is never imported, by its path in the skill's folder: all of a folder that is named. */
function whyLeftOut(path: string): SkillLeftOut['why'] | null {
  const name = basename(path).toLowerCase();
  if (name === '.git') return 'git';
  if (name === 'node_modules') return 'node_modules';
  if (path.toLowerCase() === COPY_MARKER) return 'marker';
  return isSecretSkillPath(path) ? 'secret' : null;
}
const isLeftOut = (path: string): boolean => whyLeftOut(path) !== null;

/** Every skill in a folder that is one, or that holds some; `only` reads no others. */
async function readSource(folder: string, only?: ReadonlySet<string>): Promise<{ found: Found[]; problems: string[] }> {
  if (await holdsSkill(folder)) {
    const skill = await readOne(folder);
    return typeof skill === 'string' ? { found: [], problems: [skill] } : { found: [skill], problems: [] };
  }
  const found: Found[] = [];
  const problems: string[] = [];
  const names = await namesIn(folder, SKILL_LIMITS.libraryEntries).catch(() => {
    throw new SkillProblem("That folder can't be read.");
  });
  if (names === null) throw new SkillProblem('There is too much in that folder. Choose the folder that holds the skills.');
  let bytes = 0;
  for (const name of names) {
    if (name.startsWith('.') || isLeftOut(name)) continue;
    const path = join(folder, name);
    const stat = await lstat(path).catch(() => null);
    const shown = cardLine(name, 100);
    if (stat?.isSymbolicLink()) problems.push(`${shown} is a link, so it isn't imported. To import it, choose the folder it leads to.`);
    if (!stat?.isDirectory() || !(await holdsSkill(path))) continue;
    const skill = await readOne(path);
    if (typeof skill === 'string') problems.push(`${shown}: ${skill}`);
    else if (found.some((one) => one.name === skill.name)) problems.push(`${shown}: another skill here is called ${skill.name} too.`);
    else {
      bytes += skill.files.reduce((n, file) => n + file.bytes.length, 0);
      if (bytes > SKILL_LIMITS.libraryBytes) throw new SkillProblem(`The skills there are over ${SKILL_LIMITS.libraryBytes / 1024 / 1024} MB in all. Import them a few at a time.`);
      // The files of one that wasn't asked for needn't stay in memory.
      if (!only || only.has(skill.name)) found.push(skill);
    }
  }
  if (found.length === 0 && problems.length === 0 && !only) problems.push("No skill was found. Choose a skill's own folder (it has a SKILL.md in it), or one that holds such folders.");
  return { found, problems };
}

const holdsSkill = async (folder: string): Promise<boolean> => (await lstat(join(folder, 'SKILL.md')).catch(() => null)) !== null;

/** The skill in `folder` (no link in its path), or why it can't be read. */
async function readOne(folder: string): Promise<Found | string> {
  const read = await readSkillFolder(dirname(folder), [basename(folder)], undefined, isLeftOut);
  return 'problem' in read ? read.problem : foundOf(folder, read);
}

async function foundOf(folder: string, read: { files: SkillFile[]; leftOut: string[] }): Promise<Found | string> {
  const file = read.files.find((one) => one.path === 'SKILL.md');
  if (!file) return 'There is no SKILL.md in it.';
  const said = parseBytes(file.bytes);
  if ('problem' in said) return said.problem;
  const own = read.files.filter((one) => isLicenceFile(basename(one.path)));
  const plugin = await pluginLicence(folder);
  // Its own at the top first: that is the one shown. Those of what it brings along are only judged.
  const top = own.filter((one) => !one.path.includes('/')).map((one) => one.bytes.toString('utf8'));
  const licenceTexts = [...top, ...plugin.texts];
  return {
    folder,
    name: said.name,
    description: said.description,
    licence: said.license ?? plugin.field,
    licenceTexts,
    tied: isTiedLicence([...licenceTexts, ...own.filter((one) => one.path.includes('/')).map((one) => one.bytes.toString('utf8'))], [said.license, plugin.field]),
    hash: hashSkillFiles(read.files),
    files: read.files,
    leftOut: read.leftOut.sort().map((path) => ({ path: cardLine(path, 200), why: whyLeftOut(path) ?? 'secret' })),
  };
}

/** A skill as it is shown. Its text is as written, with characters that hide or reorder text spelled out. */
export function viewOf(skill: Pick<Found, 'name' | 'description' | 'licence' | 'licenceTexts' | 'files'>): SkillView {
  const text = readable(skill.files.find((file) => file.path === 'SKILL.md')?.bytes.toString('utf8') ?? '');
  const licence = skill.licenceTexts[0];
  return {
    name: skill.name,
    description: cardLine(skill.description, MAX_SKILL_DESCRIPTION),
    licence: licenceLabel(skill.licence, licence ?? null),
    licenceText: licence === undefined ? null : readable(licence).slice(0, MAX_SKILL_TEXT),
    text: text.slice(0, MAX_SKILL_TEXT),
    textCut: text.length > MAX_SKILL_TEXT,
    paths: skill.files.map((file) => cardLine(file.path, 300)).sort(),
  };
}
/** Text to look at before trusting it: hidden characters are spelled out. The mark after an emoji only says to draw it in colour. */
export const readable = (text: string): string => revealHidden(text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/(?<=\p{Extended_Pictographic})\uFE0F/gu, ''));

/** One skill of a folder of skills, such as a project's, as text; `hash` is `Skill.hash`. */
export async function viewSkillIn(base: string, parts: string[]): Promise<(SkillView & { hash: string }) | null> {
  // Its secrets are named among its files and not left out: they count in the hash.
  const read = await readSkillFolder(base, parts);
  if ('problem' in read) return null;
  const skill = await foundOf(join(base, ...parts), read);
  return typeof skill === 'string' ? null : { ...viewOf(skill), hash: skill.hash };
}

/** The licence of the plugin a skill is in: its files' texts, and what its manifest names. */
async function pluginLicence(skill: string): Promise<{ texts: string[]; field: string | null }> {
  let at = skill;
  for (let n = 0; n <= PLUGIN_ABOVE; n++, at = dirname(at)) {
    const manifest = await localText(join(at, '.claude-plugin', 'plugin.json'));
    if (manifest === null) continue;
    let field: unknown;
    try {
      field = (JSON.parse(manifest) as { license?: unknown } | null)?.license;
    } catch {
      field = undefined;
    }
    // One that is the plugin itself has its licence files already.
    return { texts: n === 0 ? [] : await licenceFilesIn(at), field: cardLine(field, 200) || null };
  }
  return { texts: [], field: null };
}

async function licenceFilesIn(folder: string): Promise<string[]> {
  const texts: string[] = [];
  for (const name of (await readdir(folder).catch((): string[] => [])).filter(isLicenceFile).sort()) {
    const text = await localText(join(folder, name));
    if (text !== null) texts.push(text);
  }
  return texts;
}

/** A small plain file on this machine as text, or null. */
async function localText(path: string): Promise<string | null> {
  const real = await localPath(path);
  if (real === null) return null;
  try {
    const stat = await lstat(real);
    return stat.isFile() && stat.size <= MAX_LICENCE_BYTES ? await readFile(real, 'utf8') : null;
  } catch {
    return null;
  }
}

/** A folder in a Claude plugin cache: `plugins/cache/<marketplace>/<plugin>/<version>/<rest>`. */
interface PluginPath {
  plugin: string;
  version: number[];
  rest: string[];
}

function pluginPath(folder: string): PluginPath | null {
  const parts = folder.split(/[\\/]/);
  const at = parts.findIndex((part, n) => part.toLowerCase() === 'plugins' && parts[n + 1]?.toLowerCase() === 'cache');
  const version = at === -1 ? null : versionOf(parts[at + 4] ?? '');
  return version === null ? null : { plugin: parts.slice(0, at + 4).join('/'), version, rest: parts.slice(at + 5) };
}

/** `7.0.2` as numbers. Null for a commit's name, which some plugins have instead and which says nothing of its age. */
const versionOf = (name: string): number[] | null => (/^v?\d{1,9}(?:\.\d{1,9}){1,4}$/.test(name) ? name.replace(/^v/, '').split('.').map(Number) : null);

function compareVersions(a: number[], b: number[]): number {
  for (let n = 0; n < Math.max(a.length, b.length); n++) if ((a[n] ?? 0) !== (b[n] ?? 0)) return (a[n] ?? 0) - (b[n] ?? 0);
  return 0;
}

/** The skill in the highest version of its plugin that is there, when that is newer than this one. */
async function latestIn(from: PluginPath): Promise<{ skill: Found; version: string } | null> {
  const plugin = await localPath(from.plugin);
  if (plugin === null) return null;
  const versions = (await readdir(plugin).catch((): string[] => []))
    .map((name) => ({ name, version: versionOf(name) }))
    .filter((one): one is { name: string; version: number[] } => one.version !== null && compareVersions(one.version, from.version) > 0)
    .sort((a, b) => compareVersions(b.version, a.version));
  for (const { name } of versions) {
    const folder = await localPath(join(plugin, name, ...from.rest));
    if (folder === null || !(await holdsSkill(folder))) continue;
    const skill = await readOne(folder);
    return typeof skill === 'string' ? null : { skill, version: name };
  }
  return null;
}
