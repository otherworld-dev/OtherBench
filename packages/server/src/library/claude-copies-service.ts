import { randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { SKILL_NAME, type Skill, type SkillLibrary, type SkillList } from '@otherbench/core/domain/skills.js';
import { isNetworkPath } from '../shared/notes-home.js';
import { ProjectGit } from '../shared/project-git.js';
import type { SetupWatchService } from '../shared/setup-watch.js';
import { COPY_MARKER, CopyProblem, copyProblemText, moveOwnCopy, syncClaudeCopies, type CopyState } from './claude-copies.js';
import { pluginSkillNames } from './claude-plugins.js';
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
   * then says what there is. A folder where a reply is running is done when that has ended.
   */
  sync(workspaceRoot?: string | null): Promise<void>;
  states(): ClaudeCopyStates[];
  /**
   * The user's click only: in each Claude config folder where Claude Code has their own (or an edited) copy of this
   * library skill, that goes to `library/replaced` in the data folder and the library's takes its place. Throws a
   * `CopyProblem` when nothing could be replaced or one couldn't be moved; that one is then as it was.
   */
  replaceOwnCopy(name: string): Promise<void>;
  /** A reply has ended: the folders that waited for one are looked at again. */
  replyEnded(): void;
  /** Starts nothing more. `settled` is when what was under way has ended. */
  stop(): void;
  settled(): Promise<void>;
}

export interface ClaudeCopiesDeps {
  library: Pick<SkillLibrary, 'list'>;
  dataDir: string;
  /** This OtherBench's own id, kept in each copy's marker. */
  owner: string;
  /** Every Claude config folder this OtherBench runs Claude Code with. */
  configDirs: () => string[];
  /** The library folders of projects allowed at some time (`ProjectTrust.folders`). */
  trusted: () => string[];
  watch: Pick<SetupWatchService, 'whileUnwatched'>;
  /** Whether a reply is running in this project or a folder around or in it. */
  replyIn: (folder: string) => boolean;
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

  /** Brings one `skills` folder up to date. */
  const bring = async (i: { folder: string; project: string | null; library: Skill[]; unreadable: ReadonlySet<string>; plugins: ReadonlySet<string>; mayAdd?: ReadonlySet<string>; problems?: ClaudeCopyStates['problems'] }): Promise<void> => {
    const problems = [...(i.problems ?? [])];
    const states = await syncClaudeCopies({
      library: i.library,
      claudeSkillsDir: i.folder,
      pluginSkillNames: i.plugins,
      owner: d.owner,
      unreadable: i.unreadable,
      ...(i.mayAdd ? { mayAdd: i.mayAdd } : {}),
      problem: (name, problem) => problems.push({ name, problem }),
      stopped: () => stopped,
    });
    for (const { name, problem } of problems) say(i.folder, name, problem);
    // A project that is gone, or has none, isn't worth a word.
    if (i.project !== null && states.size === 0 && problems.length === 0) all.delete(i.folder);
    else all.set(i.folder, { folder: i.folder, project: i.project, states, problems });
  };

  /** Nothing is done in this folder; what it had stays known. */
  const leave = (folder: string, project: string | null, problem: string): void => {
    say(folder, null, problem);
    all.set(folder, { folder, project, states: all.get(folder)?.states ?? new Map(), problems: [{ name: null, problem }] });
  };

  const machine = async (): Promise<void> => {
    const list = await d.library.list(null);
    const dirs = distinct(d.configDirs());
    for (const known of [...all.values()]) if (known.project === null && !dirs.some((dir) => join(dir, 'skills') === known.folder)) all.delete(known.folder);
    for (const dir of dirs) {
      if (stopped) return;
      const folder = join(dir, 'skills');
      const library = usable(list, join(d.dataDir, 'library', 'skills'));
      if (isNetworkPath(dir)) leave(folder, null, NETWORK);
      else if (library === null) leave(folder, null, NOT_READ);
      else {
        const plugins = await pluginSkillNames(dir);
        if (!(await d.watch.whileUnwatched(dir, () => bring({ folder, project: null, library: list.skills, unreadable: library, plugins })))) waiting.add(MACHINE);
      }
    }
  };

  const project = async (root: string): Promise<void> => {
    const folder = join(root, '.claude', 'skills');
    // Judged by the path alone.
    if (isNetworkPath(root)) return leave(folder, root, NETWORK);
    if (d.replyIn(root)) return void waiting.add(root);
    const list = await d.library.list(root);
    const unreadable = usable(list, join(root, '.agents', 'skills'));
    if (unreadable === null) return leave(folder, root, NOT_READ);
    // None until allowed; when they changed since, the copies go until that is allowed too, as for the other AIs.
    const library = list.skills.filter((skill) => skill.level === 'project');
    const mayAdd = await hiddenFromGit(root, library);
    const shown = library.some((skill) => !mayAdd.has(skill.name));
    if (stopped) return;
    const done = await d.watch.whileUnwatched(root, async () => {
      // A plugin's skill of the same name is another skill: here the project's own wins.
      await bring({ folder, project: root, library, unreadable, plugins: new Set(), mayAdd, ...(shown ? { problems: [{ name: null, problem: NOT_IGNORED }] } : {}) });
    });
    if (!done) waiting.add(root);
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
        let count = 0;
        const failed: unknown[] = [];
        for (const dir of distinct(d.configDirs())) {
          if (stopped || isNetworkPath(dir) || (await pluginSkillNames(dir)).has(name)) continue;
          try {
            const free = await d.watch.whileUnwatched(dir, async () => {
              if ((await moveOwnCopy({ name, claudeSkillsDir: join(dir, 'skills'), owner: d.owner, dataDir: d.dataDir })) !== false) count++;
            });
            if (!free) throw new CopyProblem('A reply is running there, or a change waits for your answer. Try again after that.');
          } catch (err) {
            failed.push(err);
          }
        }
        return { count, failed };
      });
      if (moved.count > 0) await sync();
      if (moved.failed.length > 0) throw new CopyProblem(copyProblemText(moved.failed[0]));
      if (moved.count === 0) throw new CopyProblem(`Claude Code has no copy of your own of "${name}".`);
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
 * The project's skills git would show nothing of once copied to `.claude/skills`: every file is ignored there, and so
 * is one of any other name. With no copy to make, git isn't asked. None when there is no repository, or git can't say.
 */
async function hiddenFromGit(root: string, skills: Skill[]): Promise<ReadonlySet<string>> {
  const isThere = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);
  const missing: Skill[] = [];
  // One that has something at its name already is judged by what that is (its marker), not by git.
  if (await isThere(join(root, '.claude'))) for (const skill of skills) if (!(await isThere(join(root, '.claude', 'skills', skill.name)))) missing.push(skill);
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
      if ((await git.visible(names.map((name) => `.claude/skills/${skill.name}/${name}`))).length === 0) hidden.add(skill.name);
    }
  } catch {
    // Not a repository, or git can't say: not known to be ignored.
  } finally {
    git.close();
  }
  return hidden;
}
