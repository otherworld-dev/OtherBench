import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isProtectedAgentPath, secretPathRefusal } from '@otherbench/core/domain/agent-tools.js';
import { claudeConfigDir } from '@otherbench/core/domain/claude-config-dir.js';
import { containPath, PathEscapeError } from '@otherbench/core/domain/paths.js';
import { importsOf, isRulesPointer } from '@otherbench/core/domain/project-rules.js';
import { claudeNotesHome, isWithin, NOTES_SETTING } from './notes-home.js';
import { ProjectGit } from './project-git.js';
import { readRuleFile } from './rule-file.js';

/**
 * Moves one project's rules from `CLAUDE.md` to `AGENTS.md`, which every AI
 * reads, and its notes to `.agents/memory` (docs/features/shared-rules.md).
 * `otherbench move-rules` is its only caller.
 *
 * It never commits, stages or touches a branch, and it never makes something
 * public that wasn't: a private file's ignore line is in place, and git agrees,
 * before the new file is. Everything is worked out first (`makePlan`) and
 * nothing is written while there is a problem. The writes go in an order where
 * stopping after any of them leaves the project working, and running it again
 * finishes: the ignore lines, the notes, then the rules. New text is made ready
 * inside `.git`, where git never lists it, and renamed into place.
 */

const AGENTS = 'AGENTS.md';
const OLD_FILES = ['CLAUDE.md', '.claude/CLAUDE.md'];
const NOTES = '.agents/memory';
const LOCAL_SETTINGS = '.claude/settings.local.json';
const SHARED_SETTINGS = '.claude/settings.json';
const GITIGNORE = '.gitignore';
const EXCLUDE = '.git/info/exclude';
/** The command's own folder. `tmp` in it holds what is being made ready; `OLD_NOTES` names a notes folder still to be renamed. */
const WORK = '.git/otherbench-move';
const OLD_NOTES = `${WORK}/old-notes`;
const BACKUP = 'If you back up only .claude, AGENTS.md and .agents/memory are outside that backup.';

export interface MoveOptions {
  /** Moves the rules only. */
  keepNotes?: boolean;
  /** The Claude config folder. Defaults to this machine's. */
  configDir?: string;
  /** Called with each step's text just before it is done. */
  onStep?: (step: string) => void;
}

/** Why the project can't be moved as it is. Nothing has been written. */
class Problem extends Error {}

/** One line of the plan. One without `run` is something for the user to know or do. */
interface Step {
  text: string;
  run?: () => void | Promise<void>;
}

interface Context {
  root: string;
  git: ProjectGit;
  configDir: string;
}

/** What moving the project in `folder` would do, in order, and what stands in the way. Writes nothing in it. */
export async function planMove(folder: string, o: MoveOptions = {}): Promise<{ steps: string[]; problems: string[] }> {
  return withPlan(folder, o, ({ steps, problems }) => ({ steps: steps.map((s) => s.text), problems }));
}

/** Moves the project. Throws with nothing written when the plan has a problem, or says what was and wasn't done when a step fails. */
export async function runMove(folder: string, o: MoveOptions = {}): Promise<void> {
  await withPlan(folder, o, async ({ root, steps, problems }) => {
    if (root === null || problems.length > 0) throw new Problem(`Nothing was changed. ${problems.join(' ')}`);
    const work = steps.filter((s) => s.run !== undefined);
    let done = 0;
    try {
      clearWork(root, false);
      for (const step of work) {
        o.onStep?.(step.text);
        await step.run?.();
        done++;
      }
      clearWork(root, true);
    } catch (err) {
      try {
        clearWork(root, false);
      } catch {
        // Copies left inside .git; the next run clears them.
      }
      const list = (title: string, some: Step[]): string[] => (some.length === 0 ? [] : [title, ...some.map((s) => `- ${s.text}`)]);
      throw new Error(
        [
          `Stopped: ${messageOf(err)}`,
          ...(done === 0 ? ['Nothing was changed before that.'] : list('Done before that:', work.slice(0, done))),
          ...list('Not done:', work.slice(done)),
          'The project still works as it is. Run the command again to finish, or to see what is in the way.',
        ].join('\n'),
        { cause: err }
      );
    }
  });
}

interface Plan {
  /** The project's folder, links resolved. Null when it can't be used at all. */
  root: string | null;
  steps: Step[];
  problems: string[];
}

async function withPlan<T>(folder: string, o: MoveOptions, use: (plan: Plan) => T | Promise<T>): Promise<T> {
  let root: string;
  try {
    root = projectRoot(folder);
  } catch (err) {
    return use({ root: null, steps: [], problems: [messageOf(err)] });
  }
  const git = new ProjectGit(root);
  try {
    return await use(await makePlan({ root, git, configDir: o.configDir ?? claudeConfigDir(process.env) }, o.keepNotes === true));
  } finally {
    git.close();
  }
}

async function makePlan(c: Context, keepNotes: boolean): Promise<Plan> {
  try {
    await checkRepository(c);
  } catch (err) {
    return { root: null, steps: [], problems: [messageOf(err)] };
  }
  const problems: string[] = [];
  const part = async (plan: () => Promise<PartPlan>): Promise<PartPlan> => {
    try {
      return await plan();
    } catch (err) {
      problems.push(messageOf(err));
      return { ignore: [], move: [], after: [] };
    }
  };
  const rules = await part(() => planRules(c));
  const notes = keepNotes ? { ignore: [], move: [], after: [{ text: 'The notes stay where they are.' }] } : await part(() => planNotes(c));
  return {
    root: c.root,
    steps: [...rules.ignore, ...notes.ignore, ...notes.move, ...rules.move, ...rules.after, ...notes.after, { text: BACKUP }],
    problems,
  };
}

interface PartPlan {
  ignore: Step[];
  move: Step[];
  after: Step[];
}

/** The folder as the system itself writes it: the notes setting gets this path, and Claude Code names its own folder after it. */
function projectRoot(folder: string): string {
  const given = resolve(folder);
  if (!lstatSync(given, { throwIfNoEntry: false })) throw new Problem(`There is no folder ${given}.`);
  const real = realpathSync.native(given);
  // A mapped drive resolves to its share, which is not how anything else here names it.
  const root = isNetworkPath(real) && !isNetworkPath(given) ? given : real;
  if (!lstatSync(root).isDirectory()) throw new Problem(`${given} isn't a folder.`);
  return containPath(root, '.');
}

async function checkRepository({ root, git }: Context): Promise<void> {
  const dotGit = lstatSync(join(root, '.git'), { throwIfNoEntry: false });
  if (dotGit?.isFile()) throw new Problem(`${root} is a git worktree or submodule. Run this on the project's main folder.`);
  if (dotGit?.isSymbolicLink()) throw new Problem(`${root}'s .git is a link, so OtherBench won't write there.`);
  const top = await git.top();
  if (!samePath(top, root)) throw new Problem(`${root} isn't the top folder of its git repository. That is ${top}.`);
  if (!dotGit?.isDirectory() || existsSync(join(root, '.git', 'commondir'))) throw new Problem(`${root}'s .git isn't an ordinary one, so OtherBench won't write there.`);
}

// ---- The rules ----

async function planRules(c: Context): Promise<PartPlan> {
  const { root, git } = c;
  const found = OLD_FILES.filter((path) => entry(root, path) !== null);
  const [file] = found;
  if (file === undefined) throw new Problem('There is no CLAUDE.md or .claude/CLAUDE.md to move.');
  if (found.length > 1) throw new Problem('There are both a CLAUDE.md and a .claude/CLAUDE.md. Make them one file first.');
  const bytes = read(root, file) ?? Buffer.alloc(0);
  const text = bytes.toString('utf8');
  if (isRulesPointer(file, text) || /^@(\.\.\/)?AGENTS\.md$/.test(text.trim())) throw new Problem(`${file} already only points to AGENTS.md.`);
  if (text.trim() === '') throw new Problem(`${file} is empty.`);
  const broken = file === 'CLAUDE.md' ? [] : importsThatWouldChange(root, dirname(file), text);
  if (broken.length > 0) throw new Problem(`${file} imports files by a path from its own folder, which would name another file from the top folder: ${broken.join(', ')}. Take those lines out first, and add them to AGENTS.md afterwards, written from the top folder.`);
  const state = await git.state(file, bytes);
  if (state === 'changed') throw new Problem(`${file} has uncommitted changes. Commit them first.`);
  const existing = read(root, AGENTS);
  if ((await git.tracked(AGENTS)).length > 0) throw new Problem('Git already tracks an AGENTS.md here.');
  // The same text is a move that stopped before the pointer was written.
  if (existing !== null && !existing.equals(bytes)) throw new Problem('There is already an AGENTS.md with other text.');

  const isPrivate = state === 'untracked';
  const rule = await git.rule(AGENTS);
  const ignore: Step[] = [];
  const after: Step[] = [];
  if (isPrivate) {
    const own = await git.rule(file);
    if (rule?.ignores !== true) {
      const where = await ignoreFileFor(c, file, own?.ignores === true ? own : null);
      ignore.push(ignoreStep(c, { file: where, line: `/${AGENTS}`, probe: AGENTS, rule }));
      if (where === GITIGNORE) after.push({ text: 'The new line in .gitignore is left for you to commit.' });
    }
    if (own?.ignores !== true) after.push({ text: `Git neither tracks nor ignores ${file}, so its text is treated as private: git won't list AGENTS.md. To share it, take its line out of ${EXCLUDE} and add it.` });
  } else {
    after.push({ text: `Git will show ${file} as changed and AGENTS.md as a new file. Add and commit both yourself.` });
    if (rule?.ignores === true) after.push({ text: `An ignore rule (${rule.pattern} in ${rule.source}) hides AGENTS.md from git, so adding it takes git add -f AGENTS.md.` });
  }

  const pointer = file === 'CLAUDE.md' ? '@AGENTS.md' : '@../AGENTS.md';
  const move: Step[] = [
    ...(existing !== null
      ? []
      : [
          {
            text: `Write AGENTS.md with the text of ${file}, unchanged.`,
            run: async () => {
              if (!read(root, file)?.equals(bytes)) throw new Error(`${file} changed since the plan was made.`);
              if (isPrivate && !(await git.ignores(AGENTS))) throw new Error("Git doesn't ignore AGENTS.md any more.");
              await write(root, AGENTS, bytes, null);
            },
          },
        ]),
    {
      text: `Replace ${file} with one line, ${pointer}`,
      run: async () => {
        if (!read(root, AGENTS)?.equals(bytes)) throw new Error('AGENTS.md changed since the plan was made.');
        await write(root, file, Buffer.from(pointer), bytes);
      },
    },
  ];
  return { ignore, move, after };
}

/** The imports in a rules file in `folder` that lead to a file from there, or would from the top folder. A mention of nothing (`@adam`) isn't one. */
function importsThatWouldChange(root: string, folder: string, text: string): string[] {
  const there = (path: string): boolean => {
    try {
      return lstatSync(containPath(root, path), { throwIfNoEntry: false })?.isDirectory() === false;
    } catch (err) {
      // Outside the project: not looked at, and taken to be a file.
      return err instanceof PathEscapeError;
    }
  };
  const relativeOnes = importsOf(text).filter((path) => !path.startsWith('~') && !isAbsolute(path));
  return [...new Set(relativeOnes)].filter((path) => there(join(folder, path)) || there(path)).map((path) => `@${path}`);
}

/**
 * The ignore file the line for AGENTS.md goes in: the project's own
 * `.gitignore` when it is what names the old file and only that file, else
 * `.git/info/exclude`. A `.gitignore` with changes of the user's is left alone.
 */
async function ignoreFileFor({ root, git }: Context, file: string, rule: { source: string; pattern: string } | null): Promise<string> {
  const names = rule?.pattern.replace(/^(\*\*)?\//, '').toLowerCase();
  if (rule?.source !== GITIGNORE || (names !== file.toLowerCase() && names !== 'claude.md')) return EXCLUDE;
  try {
    const bytes = read(root, GITIGNORE);
    return bytes !== null && (await git.state(GITIGNORE, bytes)) !== 'changed' ? GITIGNORE : EXCLUDE;
  } catch (err) {
    if (err instanceof Problem) return EXCLUDE;
    throw err;
  }
}

/** Adds one line to an ignore file, then checks that git ignores `probe`. `rule` is what decides about `probe` now. */
function ignoreStep({ root, git }: Context, i: { file: string; line: string; probe: string; rule: { source: string; pattern: string; ignores: boolean } | null }): Step {
  // Every .gitignore outranks .git/info/exclude; a line at the end of the same file wins.
  if (i.rule?.ignores === false && i.file !== i.rule.source) throw new Problem(`The rule ${i.rule.pattern} in ${i.rule.source} keeps git from ignoring ${i.probe}. Take it out first.`);
  read(root, i.file);
  return {
    text: `Add the line ${i.line} to ${i.file}, so git ignores it.`,
    run: async () => {
      const before = read(root, i.file);
      const old = before?.toString('utf8') ?? '';
      const eol = old.includes('\r\n') ? '\r\n' : '\n';
      await write(root, i.file, Buffer.concat([before ?? Buffer.alloc(0), Buffer.from(`${old === '' || old.endsWith('\n') ? '' : eol}${i.line}${eol}`)]), before);
      if (!(await git.ignores(i.probe))) throw new Error(`The line ${i.line} is in ${i.file}, but git still doesn't ignore ${i.probe}. Nothing was written after it.`);
    },
  };
}

// ---- The notes ----

async function planNotes(c: Context): Promise<PartPlan> {
  const { root, git } = c;
  const target = join(root, '.agents', 'memory');
  const there = entry(root, NOTES);
  if (there !== null && !there.isDirectory()) throw new Problem(`${NOTES} isn't a folder.`);
  const setting = notesSetting(root);
  const pointed = setting.dir !== null && samePath(setting.dir, target);
  const pending = there !== null && pointed ? leftToRename(root) : null;
  const old = !pointed ? oldNotes(c, setting) : pending === null ? null : { path: join(root, pending), inside: pending };
  const settled = there === null && old === null;
  if (settled || (pointed && old === null)) {
    return { ignore: [], move: [], after: [{ text: settled ? 'There are no notes to move.' : `The notes are already in ${NOTES}.` }] };
  }

  const inGit = await git.tracked(NOTES);
  if (there === null && inGit.length > 0) throw new Problem(`Git tracks files in ${NOTES}, which isn't there. Commit or restore them first.`);
  if (there !== null && old !== null && pending === null && !holdsAll(old.path, target)) throw new Problem(`${NOTES} holds different notes from ${shown(old)}. Make them one folder first, or use --keep-notes.`);
  if (old !== null) listNotes(old.path);

  const ignore: Step[] = [];
  const hide = async (folder: string, line: string): Promise<void> => {
    const probe = `${folder}/MEMORY.md`;
    const rule = await git.rule(probe);
    if (rule?.ignores !== true) ignore.push(ignoreStep(c, { file: EXCLUDE, line, probe, rule }));
  };
  if (inGit.length === 0) await hide(NOTES, `${NOTES}/`);

  const move: Step[] = [];
  const after: Step[] = [];
  if (there === null && old !== null) {
    move.push({ text: `Copy the notes in ${shown(old)} to ${NOTES} and compare every file.`, run: () => copyNotes(root, old.path, target) });
  }
  const moved = old?.inside != null ? freeName(root, old.inside) : null;
  if (!pointed) {
    const text = setJsonKey(setting.text ?? '{}\n', NOTES_SETTING, target, setting.file);
    move.push({
      text: `Set ${NOTES_SETTING} in ${setting.file} to ${target}.`,
      run: async () => {
        if (old !== null && !holdsAll(old.path, target)) throw new Error(`The notes in ${shown(old)} changed while they were being copied. Remove ${NOTES}, then run this again.`);
        if (old?.inside != null) await write(root, OLD_NOTES, Buffer.from(old.inside), read(root, OLD_NOTES));
        await write(root, setting.file, Buffer.from(text), setting.text === null ? null : Buffer.from(setting.text));
      },
    });
    if ((await git.tracked(setting.file)).length > 0) after.push({ text: `Git tracks ${setting.file}, so it will show as a change, with a path that is only right on this computer.` });
    else if ((await git.rule(setting.file))?.ignores !== true) after.push({ text: `Git doesn't ignore ${setting.file}, so it will show as an untracked file.` });
  }
  if (old?.inside != null && moved !== null) {
    const from = old.inside;
    await hide(moved, `/${moved.replace(/[\\*?[\]]/g, '\\$&')}/`);
    if ((await git.tracked(from)).length > 0) after.push({ text: `Git tracks files in ${from}, so they will show as deleted.` });
    move.push({
      text: `Rename ${from} to ${moved}. Delete it once you're happy with the move.`,
      run: async () => {
        if (entry(root, from) === null || entry(root, moved) !== null) throw new Error(`${from} or ${moved} changed since the plan was made.`);
        if (!(await git.ignores(`${moved}/MEMORY.md`))) throw new Error(`Git doesn't ignore ${moved}, so ${from} keeps its name.`);
        await rename(containPath(root, from), containPath(root, moved));
      },
    });
  } else if (old !== null) {
    after.push({ text: `${old.path} is outside the project and stays as it is.` });
  }
  return { ignore, move, after };
}

interface OldNotes {
  path: string;
  /** Its path in the project, with `/`; null when it is outside. */
  inside: string | null;
}

const shown = (notes: OldNotes): string => notes.inside ?? notes.path;

/** The project's settings file that says where Claude Code keeps the notes; its local one, there or not, when neither does. */
function notesSetting(root: string): { file: string; text: string | null; dir: string | null } {
  let local: string | null = null;
  for (const file of [LOCAL_SETTINGS, SHARED_SETTINGS]) {
    const text = read(root, file)?.toString('utf8') ?? null;
    if (file === LOCAL_SETTINGS) local = text;
    if (text === null) continue;
    const settings = parseSettings(text, file);
    if (!Object.hasOwn(settings, NOTES_SETTING)) continue;
    const dir = settings[NOTES_SETTING];
    if (typeof dir !== 'string' || !isAbsolute(dir)) throw new Problem(`${NOTES_SETTING} in ${file} isn't a full path to a folder. Correct it, or use --keep-notes.`);
    return { file, text, dir };
  }
  return { file: LOCAL_SETTINGS, text: local, dir: null };
}

/** The notes folder Claude Code uses now, or null when there is none. */
function oldNotes({ root, configDir }: Context, setting: { file: string; dir: string | null }): OldNotes | null {
  const { dir, file } = setting;
  // Not even looked at: that alone signs in to the other machine.
  if (dir !== null && isNetworkPath(dir) && !isNetworkPath(root)) throw new Problem(`${file} keeps the notes on another machine (${dir}). Move them yourself, or use --keep-notes.`);
  if (dir !== null && !existsSync(dir)) return null;
  const path = claudeNotesHome({ workspaceRoot: root, configDir });
  if (dir !== null && (path === null || !samePath(path, dir))) throw new Problem(`${file} keeps the notes in ${dir}, which OtherBench won't use for a project's notes. Move them yourself, or use --keep-notes.`);
  if (path === null) return null;
  const within = [dir, path].find((p) => p !== null && isWithin(root, p));
  if (within == null) return { path, inside: null };
  const inside = slashed(relative(root, within));
  // A link on the way to it is refused.
  entry(root, inside);
  return { path, inside };
}

/** The old notes folder of a move that stopped just before renaming it, while it is still there. */
function leftToRename(root: string): string | null {
  const path = read(root, OLD_NOTES)?.toString('utf8') ?? '';
  if (path === '' || path === NOTES || path.startsWith('.git/') || isProtectedAgentPath(`${path}/x.md`)) return null;
  return entry(root, path)?.isDirectory() ? path : null;
}

/** `moved-<name>` beside the old folder, numbered when that is taken. */
function freeName(root: string, path: string): string {
  for (let n = 1; ; n++) {
    const name = join(dirname(path), `moved-${basename(path)}${n === 1 ? '' : `-${n}`}`);
    if (!lstatSync(join(root, name), { throwIfNoEntry: false })) return slashed(name);
  }
}

/** Everything in a notes folder, folders before what is in them. Refuses links, secrets and anything that isn't a file or a folder. */
function listNotes(dir: string): { path: string; folder: boolean }[] {
  const root = containPath(dir, '.');
  const out: { path: string; folder: boolean }[] = [];
  const walk = (at: string): void => {
    for (const name of readdirSync(join(root, at)).sort()) {
      const path = at === '' ? name : `${at}/${name}`;
      const st = entry(root, path);
      if (secretPathRefusal(path, { root, path: join(root, path) }) !== null) throw new Problem(`The notes folder holds ${path}, which may be a secret. Take it out first, or use --keep-notes.`);
      if (st === null || !(st.isDirectory() || st.isFile())) throw new Problem(`${path} in the notes folder isn't a file or a folder.`);
      out.push({ path, folder: st.isDirectory() });
      if (st.isDirectory()) walk(path);
    }
  };
  walk('');
  return out;
}

/** Whether every file and folder in `from` is in `to` too, byte for byte. */
function holdsAll(from: string, to: string): boolean {
  return listNotes(from).every(({ path, folder }) => {
    const copy = entry(to, path);
    if (copy === null || copy.isDirectory() !== folder) return false;
    return folder || readFileSync(containPath(from, path)).equals(readFileSync(containPath(to, path)));
  });
}

/** Copies the notes beside the project's own git data, compares them, and only then puts the whole folder in place. */
async function copyNotes(root: string, from: string, target: string): Promise<void> {
  const staged = join(workFolder(root), 'notes');
  mkdirSync(staged);
  for (const { path, folder } of listNotes(from)) {
    if (folder) mkdirSync(join(staged, path));
    else copyFileSync(containPath(from, path), containPath(staged, path), constants.COPYFILE_EXCL);
  }
  if (!holdsAll(from, staged)) throw new Error('A copied note differs from the original.');
  if (entry(root, NOTES) !== null) throw new Error(`${NOTES} appeared since the plan was made.`);
  mkdirSync(dirname(containPath(root, NOTES)), { recursive: true });
  await rename(staged, target);
}

// ---- Settings ----

function parseSettings(text: string, file: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Said below.
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Problem(`${file} isn't plain JSON (it may have comments), so OtherBench won't edit it. Correct it, or use --keep-notes.`);
  return value as Record<string, unknown>;
}

/** A JSON object's text with one of its own keys set to a string, and every other character as it was. */
export function setJsonKey(text: string, key: string, value: string, file = 'The file'): string {
  const before = parseSettings(text, file);
  const wanted = JSON.stringify(value);
  const own = lastValueOf(text, key);
  let after: string;
  if (own !== null) {
    after = `${text.slice(0, own.start)}${wanted}${text.slice(own.end)}`;
  } else {
    const open = text.indexOf('{');
    const close = text.lastIndexOf('}');
    const body = text.slice(open + 1, close);
    const gap = /^\s*/.exec(body)![0];
    const inner = body.trim() === '' ? `\n  ${JSON.stringify(key)}: ${wanted}\n` : `${body.trimEnd()},${gap}${JSON.stringify(key)}:${gap === '' ? '' : ' '}${wanted}${body.slice(body.trimEnd().length)}`;
    after = `${text.slice(0, open + 1)}${inner}${text.slice(close)}`;
  }
  if (!isDeepStrictEqual(parseSettings(after, file), { ...before, [key]: value })) throw new Problem(`${file} couldn't be edited safely.`);
  return after;
}

/** Where the value of the object's own `key` is in valid JSON; the last one, which is the one that counts, when it is there twice. */
function lastValueOf(text: string, key: string): { start: number; end: number } | null {
  const found: { start: number; end: number }[] = [];
  let depth = 0;
  // The value being read at the top level: its key, and where it starts once something of it has been seen.
  let current = null as { name: string; start: number; end: number } | null;
  let name: string | null = null;
  // Strings, brackets, commas and colons, and runs of anything else but white space (numbers, true, null).
  for (const m of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s"{}[\],:]+/g)) {
    const token = m[0];
    const end = m.index + token.length;
    if (depth === 1 && (token === ',' || token === '}')) {
      if (current?.name === key) found.push(current);
      current = null;
      name = null;
    } else if (depth === 1 && name === null) name = JSON.parse(token) as string;
    else if (depth >= 1 && name !== null && !(depth === 1 && token === ':')) current = { name, start: current?.start ?? m.index, end };
    if (token === '{' || token === '[') depth++;
    else if (token === '}' || token === ']') depth--;
  }
  return found.at(-1) ?? null;
}

// ---- Files ----

/**
 * What is at `path` (with `/`) in `root`, or null when nothing is. Refuses a
 * link anywhere on the way, a file with a second name (a hard link) and a name
 * in another letter case, which git would take for another file.
 */
function entry(root: string, path: string): Stats | null {
  let at = root;
  let st: Stats | undefined;
  for (const part of path.split('/')) {
    const parent = at;
    at = join(at, part);
    st = lstatSync(at, { throwIfNoEntry: false });
    if (st === undefined) return null;
    const name = slashed(relative(root, at));
    if (st.isSymbolicLink()) throw new Problem(`${name} is a link. Put the real one in its place first.`);
    const names = readdirSync(parent);
    if (!names.includes(part)) throw new Problem(`${name} is named ${names.find((n) => n.toLowerCase() === part.toLowerCase()) ?? 'otherwise'} on disk. Rename it first.`);
  }
  containPath(root, path);
  if (st?.isFile() && st.nlink > 1) throw new Problem(`${path} is a hard link: the same file has another name too. Make it a file of its own first.`);
  return st ?? null;
}

/** A small text file's bytes, or null when it isn't there. Refuses what `entry` does and anything that isn't UTF-8 text. */
function read(root: string, path: string): Buffer | null {
  const st = entry(root, path);
  if (st === null) return null;
  if (!st.isFile()) throw new Problem(`${path} isn't a file.`);
  const r = readRuleFile(root, path);
  if (typeof r === 'string') throw new Problem(`${path} isn't plain UTF-8 text, or can't be read.`);
  if (r.cut) throw new Problem(`${path} is over 1 MB.`);
  return r.bytes;
}

/** Puts `bytes` at `path` in one go. `before` is what must be there now, null for nothing. */
async function write(root: string, path: string, bytes: Buffer, before: Buffer | null): Promise<void> {
  const same = (now: Buffer | null, wanted: Buffer | null): boolean => (now === null || wanted === null ? now === wanted : now.equals(wanted));
  const staged = join(workFolder(root), randomBytes(8).toString('hex'));
  const fd = openSync(staged, 'wx');
  try {
    for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const st = entry(root, path);
  if (st !== null) chmodSync(staged, st.mode & 0o777);
  if (!same(read(root, path), before)) throw new Error(`${path} changed since the plan was made.`);
  const target = containPath(root, path);
  mkdirSync(dirname(target), { recursive: true });
  await rename(staged, target);
  if (!same(read(root, path), bytes)) throw new Error(`${path} isn't what was written. Check it.`);
}

/** Renames, trying a few more times when Windows says something has it open (a virus scanner, an editor). */
async function rename(from: string, to: string): Promise<void> {
  for (let tries = 1; ; tries++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      if (tries === 5 || !['EPERM', 'EACCES', 'EBUSY'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
      await new Promise((done) => setTimeout(done, 100 * tries));
    }
  }
}

function workFolder(root: string): string {
  entry(root, `${WORK}/tmp`);
  const dir = containPath(root, `${WORK}/tmp`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Removes the copies being made ready and, with `all`, the command's whole folder in `.git`. */
function clearWork(root: string, all: boolean): void {
  const path = all ? WORK : `${WORK}/tmp`;
  if (entry(root, path) !== null) rmSync(containPath(root, path), { recursive: true, force: true });
  if (!all && entry(root, WORK) !== null && readdirSync(join(root, WORK)).length === 0) rmSync(containPath(root, WORK), { recursive: true });
}

// ---- Paths ----

const slashed = (path: string): string => path.replaceAll('\\', '/');
const isNetworkPath = (path: string): boolean => process.platform === 'win32' && /^[\\/]{2}/.test(path);

/** Whether two paths name the same place, links and letter case (on Windows) aside. */
function samePath(a: string, b: string): boolean {
  const norm = (path: string): string => {
    let real = resolve(path);
    try {
      real = realpathSync.native(real);
    } catch {
      // Not there: compared as written.
    }
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  return norm(a) === norm(b);
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
