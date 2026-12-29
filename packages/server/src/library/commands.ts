import { join } from 'node:path';
import { COMMAND_NAME, MAX_COMMAND_FILE_BYTES, parseCommandFile, type Command } from '@otherbench/core/domain/commands.js';
import { cardLine } from '@otherbench/core/domain/card-text.js';
import { containPath } from '@otherbench/core/domain/paths.js';
import { isThere, lookThrough, plainText, readItem, ReadProblem, READS_AT_ONCE, sha256, sizeOf, stampOf, turns, type ReadFrom } from './skills.js';
import type { ProjectTrust } from './trust.js';

/** What is read of a commands folder at most, so typing `/` never waits on a huge one. */
export const MAX_COMMANDS_BYTES = 10 * 1024 * 1024;

export interface CommandProblem {
  /** The file or folder it is about. */
  path: string;
  /** The command it would be, in lower case, or null for something else. */
  name: string | null;
  problem: string;
}

/** A project's commands that wait to be allowed: `hash` is of everything in `folder`, from the same read as `commands`. */
export interface NotAllowedCommands {
  folder: string;
  hash: string;
  commands: Command[];
  /** What else is there and counts in the hash, but is no command: names, a folder's with a `/`. */
  others: string[];
  /** What can't be used and why, by name; not in `others`. */
  broken: { name: string; problem: string }[];
}

export interface CommandList {
  /** Project first, then machine, each by name; without shadowed names, and without a project's own until allowed. */
  commands: Command[];
  notAllowed: NotAllowedCommands | null;
  problems: CommandProblem[];
}

export interface CommandLibrary {
  list(workspaceRoot: string | null): Promise<CommandList>;
  /**
   * The command `/name` is here, or null when there is none. `refused`: there is one, but it can't be used, in words
   * for whoever typed it. `notAllowed`: the only one is in a project that isn't allowed, so it must not stand in the way
   * of an engine's own command of that name. Read afresh each time.
   */
  find(workspaceRoot: string | null, name: string): Promise<Command | { refused: string; notAllowed: boolean } | null>;
}

/** A Markdown file in a commands folder. `text` is null when it couldn't be read. */
export interface CommandFile {
  file: string;
  /** The command it is or would be, in lower case. */
  name: string;
  version: string;
  text: string | null;
}

export interface Scan extends NotAllowedCommands {
  files: CommandFile[];
  /** False when not everything in the folder could be looked at: then nobody can allow it. */
  whole: boolean;
  problems: CommandProblem[];
}

/**
 * The commands on this machine (`<data folder>/library/commands/<name>.md`) and in a project (`.agents/commands`), read
 * as skills are (skills.ts): a link, or a second name for a file, is a problem and nothing behind it is read. A
 * project's need allowing, apart from its skills. Until then they hide nothing of this machine's.
 */
export function createCommandLibrary(i: { dataDir: string; trust: ProjectTrust }): CommandLibrary {
  const machine = (): Promise<Scan> => scanCommands('machine', i.dataDir, MACHINE_COMMANDS);
  const projectOf = async (root: string | null): Promise<(Scan & { allowed: boolean }) | null> => {
    if (root === null) return null;
    const found = await scanCommands('project', root, ['.agents', 'commands']);
    return { ...found, allowed: found.whole && i.trust.allowed(found.folder, found.hash) };
  };
  return {
    async list(workspaceRoot) {
      const [project, own] = await Promise.all([projectOf(workspaceRoot), machine()]);
      const first = project?.allowed ? project.commands : [];
      const taken = new Set(first.map((command) => command.name));
      // One that can't be used is shown too: whoever types it is told that it isn't allowed, and has to be able to look.
      const waits = project !== null && !project.allowed && project.whole && (project.commands.length > 0 || project.problems.some((problem) => problem.name !== null));
      return {
        commands: [...first, ...own.commands.filter((command) => !taken.has(command.name))],
        notAllowed: waits ? { folder: project.folder, hash: project.hash, commands: project.commands, others: project.others, broken: project.broken } : null,
        problems: [...(project?.problems ?? []), ...own.problems],
      };
    },
    async find(workspaceRoot, name) {
      const [project, own] = await Promise.all([projectOf(workspaceRoot), machine()]);
      const commandIn = (found: Scan): Command | undefined => found.commands.find((command) => command.name === name);
      const problemIn = (found: Scan): CommandProblem | undefined => found.problems.find((problem) => problem.name === name);
      const unusable = (whose: string, problem: string, notAllowed = false): { refused: string; notAllowed: boolean } => ({ refused: `${whose}/${name} can't be used. ${problem}`, notAllowed });

      if (project?.allowed) {
        const command = commandIn(project);
        if (command) return command;
        const wrong = problemIn(project);
        if (wrong) return unusable("This project's ", wrong.problem);
      }
      const command = commandIn(own);
      if (command) return command;
      const broken = problemIn(own);
      if (broken) return unusable('', broken.problem);
      if (!project || project.allowed || !(commandIn(project) ?? problemIn(project))) return null;
      if (project.whole) return { refused: `This project's /${name} isn't allowed yet.`, notAllowed: true };
      return unusable("This project's ", project.problems.find((problem) => problem.path === project.folder)?.problem ?? '', true);
    },
  };
}

/** The commands folder of this machine's library. */
export const MACHINE_COMMANDS = ['library', 'commands'];

/** Reads a commands folder. It never throws: `problems` says what went wrong. */
export async function scanCommands(level: Command['level'], base: string, parts: string[]): Promise<Scan> {
  const folder = join(base, ...parts);
  const result: Scan = { folder, hash: '', files: [], commands: [], others: [], broken: [], problems: [], whole: false };
  const wrong = (problem: string, item?: string): void => {
    const name = item === undefined ? null : (nameOf(item)?.toLowerCase() ?? null);
    result.problems.push({ path: item === undefined ? folder : join(folder, item), name: name !== null && COMMAND_NAME.test(name) ? name : null, problem });
  };
  try {
    if (!(await isThere(base, parts))) return result;
    const { seen, missed, problem } = await lookThrough(folder);
    const from: ReadFrom = { base, real: containPath(base, '.'), parts, turn: turns(READS_AT_ONCE) };
    const lines: string[] = [];
    let bytes = 0;
    for (const item of seen) {
      const isFile = item.entries[0]!.kind === 'file';
      const name = isFile && !isReadme(item.name) ? nameOf(item.name) : null;
      const read = { text: null as string | null, why: null as string | null };
      let hash: string | null = null;
      bytes += sizeOf(item);
      read.why = item.problem ?? (bytes > MAX_COMMANDS_BYTES ? `The commands folder is over ${MAX_COMMANDS_BYTES / 1024 / 1024} MB, so this wasn't read.` : null);
      if (read.why === null) {
        try {
          hash = (await readItem(from, item, (_, content) => {
            if (name === null) return;
            if (content.length > MAX_COMMAND_FILE_BYTES) read.why = `It is over ${MAX_COMMAND_FILE_BYTES / 1024} KB.`;
            else if ((read.text = plainText(content)) === null) read.why = "It isn't plain text (UTF-8).";
          })).hash;
        } catch (err) {
          read.why = err instanceof ReadProblem ? err.message : "It couldn't be read.";
        }
      }
      // As for skills: what wasn't read still counts by its sizes and times, so a change to it is a change to the folder.
      lines.push(JSON.stringify(hash === null ? ['seen', item.name, stampOf(item.entries, false)] : ['read', item.name, hash]));
      if (name !== null) result.files.push({ file: item.name, name: name.toLowerCase(), version: hash ?? '', text: read.text });
      const command = name === null || read.text === null ? null : parseCommandFile(name, read.text);
      if (command !== null && !('problem' in command)) {
        result.commands.push({ ...command, level });
        continue;
      }
      const shown = cardLine(isFile ? item.name : `${item.name}/`, 200);
      const said = command?.problem ?? read.why;
      if (said === null || item.name.startsWith('.') || isReadme(item.name)) {
        result.others.push(shown);
        continue;
      }
      wrong(said, item.name);
      result.broken.push({ name: shown, problem: said });
    }
    for (const { name, problem: why } of missed) if (!seen.some((item) => item.name === name)) wrong(why, name);
    result.hash = sha256(lines.join('\n'));
    result.whole = missed.length === 0 && problem === null;
    if (!result.whole) {
      const [first] = missed;
      wrong(problem ?? `Some of this folder can't be looked through.${first ? ` ${JSON.stringify(cardLine(first.name, 100))}: ${first.problem}` : ''}`);
    }
  } catch (err) {
    return { folder, hash: '', files: [], commands: [], others: [], broken: [], whole: false, problems: [{ path: folder, name: null, problem: err instanceof ReadProblem ? err.message : "This folder couldn't be read." }] };
  }
  return result;
}

/** Notes about the folder: never a command, nor one that is wrong. */
const isReadme = (file: string): boolean => /^readme\.md$/i.test(file);
/** What a file would be called as a command, or null when it isn't a Markdown file. */
const nameOf = (file: string): string | null => /^(.+)\.md$/i.exec(file)?.[1] ?? null;
