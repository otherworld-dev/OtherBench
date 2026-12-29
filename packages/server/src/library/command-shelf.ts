import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cardLine } from '@otherbench/core/domain/card-text.js';
import { checkCommandDraft, CLAUDE_COMMAND_NAMES, commandFileText, commandNameProblem, hasOtherHeaderLines, MAX_COMMAND_FILE_BYTES, parseCommandFile, type CommandDraft } from '@otherbench/core/domain/commands.js';
import type { CommandShelf, ShelvedCommand } from '@otherbench/core/ports/command-shelf.js';
import type { CommandLibraryView } from '@otherbench/core/types/skill-library.js';
import { copyProblemText, dataFolder, freePlace, inTurn, move, Place, retried, statOf } from './claude-copies.js';
import { MACHINE_COMMANDS, scanCommands, type CommandFile } from './commands.js';
import { SkillProblem } from './import.js';
import { localPath } from './local-path.js';
import { namesIn } from './skills.js';

/** This machine's own commands (`<data folder>/library/commands`), to look at and to change. */
export interface LibraryCommands extends CommandShelf {
  view(): Promise<Omit<CommandLibraryView, 'canChange'>>;
  /**
   * The user's own change. `seen` is the version it was made from, or null for a new command: with anything else there
   * now it is refused, and nothing is written. Lines in the file's header OtherBench doesn't use stay.
   */
  save(draft: CommandDraft, seen: string | null): Promise<void>;
  /** Moves a command's file to `library/replaced`, and gives where it is now. */
  remove(name: string, seen: string): Promise<string>;
}

const FOLDER = 'commands';
/** The most names looked at in one of Claude's folders. */
const MAX_CLAUDE_NAMES = 2000;

/**
 * A command is written whole beside the others and renamed into place, never through a link, one change at a time in
 * the library. Between the last look at a file and the rename over it there is no lock, only no time to speak of.
 */
export function createCommandShelf(i: { dataDir: string; claudeDirs: () => string[]; changed?: () => void; now?: () => Date }): LibraryCommands {
  const library = join(i.dataDir, 'library');
  const place = new Place(library);

  type Shelved = Omit<ShelvedCommand, 'otherLines'> & { file: string; text: string };
  /** The command of this name. Throws when something else has the name: that is the user's to look at. */
  const find = async (name: string): Promise<Shelved | null> => {
    const wrong = commandNameProblem(name);
    if (wrong !== null) throw new SkillProblem(wrong);
    place.at([FOLDER]);
    const { files, commands, problems, folder, hash } = await scanCommands('machine', i.dataDir, MACHINE_COMMANDS);
    // Windows takes any case, so nowhere may two differ in that alone.
    const [one, another] = files.filter((file: CommandFile) => file.name === name);
    const command = commands.find((c) => c.name === name);
    if (one && !another && command && one.text !== null) {
      const { description, argumentHint, instructions } = command;
      return { draft: { name, description, argumentHint, instructions }, version: one.version, file: one.file, text: one.text };
    }
    const why = problems.find((p) => p.name === name)?.problem;
    if (one || why !== undefined) throw new SkillProblem(`${join(folder, one ? cardLine(one.file, 80) : `${name}.md`)} is there already, and can't be used as a command. ${another ? 'There are two of that name.' : (why ?? '')} Rename or move it first.`, 409);
    // Nothing of the folder was read.
    if (hash === '' && problems[0]) throw new SkillProblem(problems[0].problem, 409);
    if ((await statOf(place.at([FOLDER, `${name}.md`]))) !== null) throw new SkillProblem(`Something that isn't a command's file is at ${join(folder, `${name}.md`)}. Move it first.`, 409);
    return null;
  };

  const same = (there: Shelved | null, seen: string | null, name: string): void => {
    if ((there?.version ?? null) === seen) return;
    if (seen === null) throw new SkillProblem(`There is a command called ${name} already.`, 409);
    throw new SkillProblem(there === null ? `/${name} isn't there any more: its file was moved or deleted.` : `/${name} was changed on disk since it was shown.`, 409);
  };

  const put = (given: CommandDraft, seen: string | null, proposed: boolean): Promise<void> =>
    inTurn(library, async () => {
      const draft = checkCommandDraft(given);
      if ('problem' in draft) throw new SkillProblem(draft.problem);
      const { name } = draft;
      const there = await find(name);
      same(there, seen, name);
      const text = commandFileText(draft, proposed ? undefined : there?.text);
      if (Buffer.byteLength(text) > MAX_COMMAND_FILE_BYTES) throw new SkillProblem(`It is too long: a command's file can be at most ${MAX_COMMAND_FILE_BYTES / 1024} KB.`);
      const back = parseCommandFile(name, text);
      if ('problem' in back || back.description !== draft.description || back.argumentHint !== draft.argumentHint || back.instructions !== draft.instructions) throw new SkillProblem("It can't be saved as it is: what would be read back isn't the same.");

      await dataFolder(i.dataDir, MACHINE_COMMANDS);
      const temp = place.at([FOLDER, `.${name}-${randomBytes(6).toString('hex')}.tmp`]);
      let kept: string | null = null;
      try {
        await writeFile(temp, text, { flag: 'wx', flush: true });
        if (proposed && there) {
          const to = await freePlace(i.dataDir, name, i.now?.(), '.md');
          await copyFile(place.at([FOLDER, there.file]), to, constants.COPYFILE_EXCL);
          kept = to;
        }
        same(await find(name), seen, name);
        const target = place.at([FOLDER, there?.file ?? `${name}.md`]);
        if (there) await retried(() => rename(temp, target));
        else await move(temp, target);
      } catch (err) {
        await unlink(temp).catch(() => undefined);
        if (kept !== null) await unlink(kept).catch(() => undefined);
        throw err instanceof SkillProblem ? err : new SkillProblem(`It couldn't be saved. ${copyProblemText(err)}`, 409);
      }
      i.changed?.();
    });

  const claudeNames = async (): Promise<Set<string>> => {
    const names = new Set(CLAUDE_COMMAND_NAMES);
    for (const dir of i.claudeDirs()) {
      for (const folder of ['commands', 'skills']) {
        // Names only; on another computer not even those.
        const real = await localPath(join(dir, folder));
        const found = real === null ? null : await namesIn(real, MAX_CLAUDE_NAMES).catch(() => null);
        for (const name of found ?? []) if (folder === 'skills' || /\.md$/i.test(name)) names.add(name.replace(/\.md$/i, '').toLowerCase());
      }
    }
    return names;
  };

  return {
    async view() {
      const [{ files, commands, problems, folder }, claude] = await Promise.all([scanCommands('machine', i.dataDir, MACHINE_COMMANDS), claudeNames()]);
      return {
        commands: commands
          .map(({ name, description, argumentHint, instructions }) => ({ name, description, argumentHint, instructions, version: files.find((file) => file.name === name)?.version ?? '', claudeToo: claude.has(name) }))
          .sort((a, b) => (a.name < b.name ? -1 : 1)),
        problems: problems.map(({ path, name, problem }) => ({ path, name, problem })),
        folder,
        replacedFolder: join(library, 'replaced'),
        claudeNames: [...claude].sort(),
      };
    },
    async look(name) {
      try {
        const found = await find(name);
        return found && { draft: found.draft, version: found.version, otherLines: hasOtherHeaderLines(found.text) };
      } catch (err) {
        return { problem: err instanceof SkillProblem ? err.message : copyProblemText(err) };
      }
    },
    save: (draft, seen) => put(draft, seen, false),
    saveProposed: (draft, seen) => put(draft, seen, true),
    remove: (name, seen) =>
      inTurn(library, async () => {
        const there = await find(name);
        if (there === null) throw new SkillProblem(`There is no command called ${name} here.`, 404);
        same(there, seen, name);
        const to = await freePlace(i.dataDir, name, i.now?.(), '.md');
        await move(place.at([FOLDER, there.file]), to);
        i.changed?.();
        return to;
      }),
    claudeHas: async (name) => (await claudeNames()).has(name),
  };
}
