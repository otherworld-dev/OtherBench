import { join } from 'node:path';
import { cardLine } from '@otherbench/core/domain/card-text.js';
import { cutText } from '@otherbench/core/domain/project-rules.js';
import { engineSkillNote, LOAD_SKILL, type Skill, type SkillLibrary } from '@otherbench/core/domain/skills.js';
import type { ReplySkills, ToolContext, ToolSpec } from '@otherbench/core/ports/tool-provider.js';
import { toolError } from './shell-tool.js';

/** The most of a skill's instructions one call gives, so a huge one can't fill the model's window. */
const MAX_INSTRUCTIONS = 60_000;
/** How many names a wrong one is answered with. */
const NAMED = 200;

/**
 * `load_skill`, for an engine without skills of its own: a skill's instructions, read afresh from the library, which
 * holds what may be loaded (a project's only once allowed). What it may give is the turn's (`ToolContext.skills`).
 * The instructions are text: nothing in them is run, and its scripts run only as the model's own commands, checked
 * like any other.
 */
export function loadSkillTool(library: Pick<SkillLibrary, 'find'>): ToolSpec {
  return {
    name: LOAD_SKILL,
    description: "Loads a skill, instructions for one kind of task, by its name in the list of skills. Load it before you start the task, then follow it. The result has the skill's folder too, where its other files are.",
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: "The skill's name, as the list has it." } },
      required: ['name'],
    },
    risk: 'read',
    source: 'skill',
    async execute(args: unknown, ctx: ToolContext): Promise<unknown> {
      const name = (args as { name?: unknown } | null | undefined)?.name;
      if (typeof name !== 'string' || name.trim() === '') return toolError('invalid_args', '"name" must be the name of a skill.');
      const { skills } = ctx;
      if (skills === undefined) return toolError('no_skills', 'This chat has no skills to load.');
      const found = await library.find(ctx.workspaceRoot, name.trim());
      if (found === null || skills.off.has(found.skill.name)) return toolError('unknown_skill', unknown(name, skills));
      const { skill, body } = found;
      // The project's own changed, so this machine's of that name stands in for it, or the other way round: not what was offered.
      if (skills.names.includes(skill.name) && skills.projectNames.has(skill.name) !== (skill.level === 'project')) return toolError('unknown_skill', unknown(name, skills));
      const place = skills.open(skill.folder);
      const canRead = place !== 'closed' && skills.tools.some((tool) => tool.name === 'read_file');
      const kept = cutText(body, MAX_INSTRUCTIONS);
      return {
        name: skill.name,
        folder: skill.folder,
        instructions: kept === body ? body : `${kept}\n\n${cutLine(kept, body, join(skill.folder, 'SKILL.md'), canRead)}`,
        note: noteFor(found, ctx, skills, place, canRead),
      };
    },
  };
}

function unknown(name: string, skills: ReplySkills): string {
  const asked = cardLine(name, 100);
  if (skills.names.includes(name.slice(name.indexOf(':') + 1).trim())) return `The skill "${asked}" can't be loaded any more: it was changed or removed since this reply began. Go on without it, and tell the user.`;
  const more = skills.names.length - NAMED;
  return `There is no skill "${asked}". The skills there are: ${skills.names.slice(0, NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''}.`;
}

/** Where the rest is. The line is counted without the file's header, so reading from it never skips anything. */
function cutLine(kept: string, body: string, file: string, canRead: boolean): string {
  const line = Math.max(1, kept.split('\n').length - 1);
  const size = (n: number): string => n.toLocaleString('en-GB');
  return `[Cut here: these are the first ${size(kept.length)} of ${size(body.length)} characters. ${canRead ? `Read on with read_file in ${file}, from line ${line}.` : `The rest is in ${file}, which can't be opened in this chat.`}]`;
}

function noteFor({ skill, body }: { skill: Skill; body: string }, ctx: ToolContext, skills: ReplySkills, place: ReturnType<ReplySkills['open']>, canRead: boolean): string {
  // With no folder run_command is offered, but refuses every command.
  const tools = skills.tools.filter((tool) => tool.name !== 'run_command' || ctx.workspaceRoot !== null);
  const command = tools.find((tool) => tool.name === 'run_command');
  return [
    engineSkillNote(new Set(tools.map((tool) => tool.name)), skills.codexShell),
    canRead ? `Open its other files with read_file, by their full path in its folder.${place === 'added' ? ' The folder can be read until this reply ends; load the skill again in a later one.' : ''}` : "Its other files can't be opened in this chat.",
    // The sandbox has the chat's own folders, and none of them with file access off.
    ...(command?.source === 'sandbox' && (place !== 'own' || !canRead) ? ["Its scripts can't run here: commands run in a sandbox that doesn't have its folder."] : []),
    // Codex's commands may read the project, but nothing of OtherBench's own folders, where this machine's skills are.
    ...(skills.codexShell ? [skill.level === 'project' && place === 'own' ? 'Your own commands can read its folder and run its scripts.' : `Your own commands can't open its folder, so its scripts can't be run from there${canRead ? ': read one with read_file, then do its steps with commands of your own' : ''}.`] : []),
    ...(body.includes('!`') ? ['A command written as !`...` in it has not been run.'] : []),
  ].join(' ');
}
