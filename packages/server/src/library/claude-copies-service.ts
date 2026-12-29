import { randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { SKILL_NAME, type Skill, type SkillLibrary, type SkillList } from '@otherbench/core/domain/skills.js';
import { ProjectGit } from '../shared/project-git.js';
import type { SetupWatchService } from '../shared/setup-watch.js';
import { COPY_MARKER, CopyProblem, copyProblemText, moveOwnCopy, syncClaudeCopies, workPathsOf, type CopyState } from './claude-copies.js';
import { pluginSkillNames } from './claude-plugins.js';
import { installId } from './install-id.js';
import { localPath } from './local-path.js';
import { readSkillFolder } from './skills.js';

/** What one `skills` folder of Claude Code's had after the last look. */
export interface ClaudeCopyStates {
  /** The `skills` folder. */
  folder: string;
  /** The project it belongs to, or null for a Claude config folder. */
  project: string | null;
  states: ReadonlyMap<string, CopyState>;
  /** What went wrong, for one skill or (null) for them all, in words. */
  problems: { name: string | null; problem: string }[];
}

export interface ClaudeCopies {
  /**
   * Makes every copy match the library: in each Claude config folder, in the projects whose skills were ever allowed,
   * and in `workspaceRoot`. Call it after any change to the library or to what is allowed. It never throws; `states`
   * then says what there is. A folder where a reply is running, or where a file was open, is done when a reply next ends.
   */
  sync(workspaceRoot?: string | null): Promise<void>;
  states(): ClaudeCopyStates[];
  /**
   * The user's click only: in each Claude config folder where Claude Code has their own (or an edited) copy of this
   * library skill, that goes to `library/replaced` in the data folder and the library's takes its place. Throws a
   * `CopyProblem` when nothing could be replaced, one couldn't be moved (it is then as it was), or no copy took the
   * place of one that was (the message says where that is now).
   */
  replaceOwnCopy(name: string): Promise<void>;
  /** A reply, or a command it left running, has ended: the folders that waited for that are looked at again. */
  replyEnded(): void;
  /** Starts nothing more. `settled` is when what was under way has ended. */
  stop(): void;
  settled(): Promise<void>;
}

export interface ClaudeCopiesDeps {
  library: Pick<SkillLibrary, 'list'>;
  dataDir: string;
  /** Every Claude config folder this OtherBench runs Claude Code with. */
  configDirs: () => string[];
  /** The library folders of projects allowed at some time (`ProjectTrust.folders`). */
  trusted: () => string[];
  watch: Pick<SetupWatchService, 'whileUnwatched'>;
  /** Whether a reply is running in this project or a folder around or in it. */
  replyIn: (folder: string) => boolean;
  /** Whether Claude Code is writing a reply, or runs something one left behind, on this machine: it may be reading its copies. */
  claudeReply: () => boolean;
  log?: (message: string) => void;
}

const NOT_IGNORED = "Git doesn't ignore .claude/skills in this project, so its skills aren't copied there for Claude Code.";
const NETWORK = "It is on another computer, so OtherBench doesn't copy skills there.";
const NOT_READ = "The skills library couldn't be read, so Claude Code's copies stay as they are.";
/** Every Claude config folder, among the things waiting for a reply to end. The others are projects. */
const MACHINE = '';

export function createClaudeCopies(d: ClaudeCopiesDeps): ClaudeCopies {
  const all = new Map<string, ClaudeCopyStates>();
  const waiting = new Set<string>();
  let stopped = false;
  let last: Promise<void> = Promise.resolve();

  /** One thing at a time, in the order asked. */
  const next = <T>(act: () => Promise<T>): Promise<T> => {
    const mine = last.then(act);
    last = mine.then(() => undefined, () => undefined);
    return mine;
  };

  const say = (folder: string, name: string | null, problem: string): void => {
    if (!stopped) d.log?.(`Claude Code's copies of the skills in ${folder}${name === null ? '' : `, ${name}`}: ${problem}`);
  };

  /** What went wrong in a folder, said once and not again at each try. */
  const sayNew = (folder: string, problems: ClaudeCopyStates['problems']): void => {
    const known = all.get(folder)?.problems ?? [];
    for (const { name, problem } of problems) if (!known.some((k) => k.name === name && k.problem === problem)) say(folder, name, problem);
  };

  /** Brings one `skills` folder up to date. `change` runs one change there, or gives false when it can't be made now. */
  const bring = async (i: { change: (act: () => Promise<void>) => Promise<boolean>; folder: string; project: string | null; library: Skill[]; unreadable: ReadonlySet<string>; owner: string; plugins: ReadonlySet<string>; mayAdd?: ReadonlySet<string>; problems?: ClaudeCopyStates['problems'] }): Promise<void> => {
    const problems = [...(i.problems ?? [])];
    const later = (): void => void waiting.add(i.project ?? MACHINE);
    const states = await syncClaudeCopies({
      library: i.library,
      claudeSkillsDir: i.folder,
      pluginSkillNames: i.plugins,
      owner: i.owner,
      unreadable: i.unreadable,
      // A project's wait for a reply there, whatever they are.
      ...(i.project === null ? { hold: d.claudeReply } : {}),
      ...(i.mayAdd ? { mayAdd: i.mayAdd } : {}),
      problem: (name, problem) => problems.push({ name, problem }),
      again: later,
      change: async (act) => {
        const done = await i.change(act);
        if (!done) later();
        return done;
      },
      stopped: () => stopped,
    });
    sayNew(i.folder, problems);
    // A project that is gone, or has none, isn't worth a word.
    if (i.project !== null && states.size === 0 && problems.length === 0) all.delete(i.folder);
    else all.set(i.folder, { folder: i.folder, project: i.project, states, problems });
  };

  /** Nothing is done in this folder; what it had stays known. */
  const leave = (folder: string, project: string | null, problem: string): void => {
    const problems = [{ name: null, problem }];
    sayNew(folder, problems);
    all.set(folder, { folder, project, states: all.get(folder)?.states ?? new Map(), problems });
  };

  /** Which OtherBench this is, or why that can't be told: then no copy is made or taken away. */
  const me = (): Promise<{ id: string } | { problem: string }> => installId(d.dataDir).then((id) => ({ id }), (err) => ({ problem: copyProblemText(err) }));

  const machine = async (): Promise<void> => {
    const list = await d.library.list(null);
    const owner = await me();
    const dirs = distinct(d.configDirs());
    for (const known of [...all.values()]) if (known.project === null && !dirs.some((dir) => join(dir, 'skills') === known.folder)) all.delete(known.folder);
    for (const dir of dirs) {
      if (stopped) return;
      const folder = join(dir, 'skills');
      const library = usable(list, join(d.dataDir, 'library', 'skills'));
      if ((await localPath(dir)) === null) leave(folder, null, NETWORK);
      else if (library === null) leave(folder, null, NOT_READ);
      else if ('problem' in owner) leave(folder, null, owner.problem);
      else {
        const plugins = await pluginSkillNames(dir);
        await bring({ folder, project: null, library: list.skills, unreadable: library, owner: owner.id, plugins, change: (act) => d.watch.whileUnwatched(dir, act) });
      }
    }
  };

  const project = async (root: string): Promise<void> => {
    const folder = join(root, '.claude', 'skills');
    // Judged by the path, and where the links in it say they go: nothing there is opened.
    if ((await localPath(root)) === null) return leave(folder, root, NETWORK);
    if (d.replyIn(root)) return void waiting.add(root);
    const list = await d.library.list(root);
    const unreadable = usable(list, join(root, '.agents', 'skills'));
    if (unreadable === null) return leave(folder, root, NOT_READ);
    const owner = await me();
    if ('problem' in owner) return leave(folder, root, owner.problem);
    // None until allowed; when they changed since, the copies go until that is allowed too, as for the other AIs.
    const library = list.skills.filter((skill) => skill.level === 'project');
    const mayAdd = await hiddenFromGit(root, library, owner.id);
    const shown = library.some((skill) => !mayAdd.has(skill.name));
    if (stopped) return;
    // A plugin's skill of the same name is another skill: here the project's own wins.
    await bring({
      folder,
      project: root,
      library,
      unreadable,
      owner: owner.id,
      plugins: new Set(),
      mayAdd,
      // Asked anew for each skill: a reply may have begun since the last.
      change: async (act) => !d.replyIn(root) && (await d.watch.whileUnwatched(root, act)),
      ...(shown ? { problems: [{ name: null, problem: NOT_IGNORED }] } : {}),
    });
  };

  const tidy = async (act: () => Promise<void>): Promise<void> => {
    if (stopped) return;
    try {
      await act();
    } catch (err) {
      if (!stopped) d.log?.(`Claude Code's copies of the skills library couldn't be kept up to date: ${copyProblemText(err)}`);
    }
  };

  const sync = (workspaceRoot: string | null = null): Promise<void> =>
    next(async () => {
      waiting.clear();
      await tidy(machine);
      const roots = stopped ? [] : distinct([...(workspaceRoot === null ? [] : [workspaceRoot]), ...d.trusted().flatMap(projectOf)]);
      for (const root of roots) await tidy(() => project(root));
    });

  return {
    sync,
    states: () => [...all.values()],
    async replaceOwnCopy(name) {
      const moved = await next(async () => {
        if (!SKILL_NAME.test(name) || !(await d.library.list(null)).skills.some((skill) => skill.name === name)) throw new CopyProblem(`There is no skill "${SKILL_NAME.test(name) ? name : ''}" in the library.`);
        const owner = await installId(d.dataDir);
        const done: { folder: string; to: string }[] = [];
        const failed: unknown[] = [];
        for (const dir of distinct(d.configDirs())) {
          if (stopped || (await localPath(dir)) === null || (await pluginSkillNames(dir)).has(name)) continue;
          const folder = join(dir, 'skills');
          try {
            const free = !d.claudeReply() && (await d.watch.whileUnwatched(dir, async () => {
              const to = await moveOwnCopy({ name, claudeSkillsDir: folder, owner, dataDir: d.dataDir });
              if (to === false) return;
              done.push({ folder, to });
              const known = all.get(folder);
              if (known) all.set(folder, { ...known, states: new Map(known.states).set(name, 'off') });
            }));
            if (!free) throw new CopyProblem('A reply is running there, or a change waits for your answer. Try again after that.');
          } catch (err) {
            failed.push(err);
          }
        }
        return { done, failed };
      });
      if (moved.done.length > 0) await sync();
      const problems = moved.done.filter(({ folder }) => all.get(folder)?.states.get(name) !== 'copied').map(({ folder, to }) => {
        const why = all.get(folder)?.problems.find((p) => p.name === name || p.name === null)?.problem;
        return `Your folder is now in ${to}, but the library's copy couldn't be put in its place.${why === undefined ? '' : ` ${why}`}`;
      });
      if (moved.failed.length > 0) problems.push(copyProblemText(moved.failed[0]));
      if (problems.length > 0) throw new CopyProblem(problems.join(' '));
      if (moved.done.length === 0) throw new CopyProblem(`Claude Code has no copy of your own of "${name}".`);
    },
    replyEnded() {
      if (stopped || waiting.size === 0) return;
      const again = [...waiting];
      waiting.clear();
      void next(async () => {
        for (const root of again) await tidy(() => (root === MACHINE ? machine() : project(root)));
      });
    },
    stop() {
      stopped = true;
    },
    settled: () => last,
  };
}

/** The skills whose folder is there but can't be read now, whose copies stay; null when that is the whole library. */
function usable(list: SkillList, folder: string): ReadonlySet<string> | null {
  if (list.problems.some((p) => p.folder === folder)) return null;
  return new Set(list.problems.filter((p) => dirname(p.folder) === folder).map((p) => basename(p.folder)));
}

/** The project of a library folder, when it is one of skills. */
function projectOf(folder: string): string[] {
  const root = dirname(dirname(folder));
  return folder.toLowerCase() === join(root, '.agents', 'skills').toLowerCase() ? [root] : [];
}

/** Folders without a second spelling of one: Windows takes any case. */
function distinct(folders: string[]): string[] {
  const seen = new Map<string, string>();
  for (const folder of folders) {
    const full = resolve(folder);
    const key = process.platform === 'win32' ? full.toLowerCase() : full;
    if (!seen.has(key)) seen.set(key, full);
  }
  return [...seen.values()];
}

/**
 * The project's skills git would show nothing of once copied to `.claude/skills`: every file is ignored there, so is one
 * of any other name, and so are they in the work folder they are made in. With no copy to make, git isn't asked. None
 * when there is no repository, or git can't say.
 */
async function hiddenFromGit(root: string, skills: Skill[], owner: string): Promise<ReadonlySet<string>> {
  const everySkill = new Set(skills.map((skill) => skill.name));
  // One at a time, and nothing below a link is looked at. What isn't a plain folder gets no copy: the sync says so.
  if ((await kindOf(join(root, '.claude'))) !== 'folder') return everySkill;
  const folder = await kindOf(join(root, '.claude', 'skills'));
  if (folder === 'other') return everySkill;
  const missing: Skill[] = [];
  // One that has something at its name already is judged by what that is (its marker), not by git.
  for (const skill of skills) if (folder === 'nothing' || (await kindOf(join(root, '.claude', 'skills', skill.name))) === 'nothing') missing.push(skill);
  const hidden = new Set(skills.filter((skill) => !missing.includes(skill)).map((skill) => skill.name));
  if (missing.length === 0) return hidden;
  const git = new ProjectGit(root);
  try {
    // First: it refuses a repository that leads to another machine.
    await git.top();
    for (const skill of missing) {
      const read = await readSkillFolder(root, ['.agents', 'skills', skill.name]);
      if ('problem' in read) continue;
      const names = [...read.files.map((file) => file.path), COPY_MARKER, randomBytes(8).toString('hex')];
      const paths = names.flatMap((name) => [`${skill.name}/${name}`, ...workPathsOf(owner, skill.name, name)]);
      if ((await git.visible(paths.map((path) => `.claude/skills/${path}`))).length === 0) hidden.add(skill.name);
    }
  } catch {
    // Not a repository, or git can't say: not known to be ignored.
  } finally {
    git.close();
  }
  return hidden;
}

/** What is at a path, a link not followed. 'other': a link, a file, or what can't be looked at. */
async function kindOf(path: string): Promise<'nothing' | 'folder' | 'other'> {
  try {
    return (await lstat(path)).isDirectory() ? 'folder' : 'other';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'nothing' : 'other';
  }
}
