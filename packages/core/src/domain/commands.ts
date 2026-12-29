/**
 * Commands (docs/superpowers spec 2026-12-26-switchable-engines-design, 6.3): a Markdown file whose text is sent when
 * the user types `/name`, the same for every AI. A command only adds text: it approves nothing and runs nothing. Pure
 * (no Node imports): the server reads the files and fills one in just before a turn starts.
 */
import type { Part } from '../types/messages.js';
import { cardLine } from './card-text.js';
import { MAX_SKILL_DESCRIPTION, readHeader, SKILL_NAME } from './skills.js';

export interface Command {
  name: string;
  /** One clean line. */
  description: string;
  /** What may follow the name, such as `[version]`: one clean line, '' when the file names none. */
  argumentHint: string;
  /** What is sent, with `$ARGUMENTS` where the typed text goes. */
  instructions: string;
  level: 'machine' | 'project';
}

export const COMMAND_NAME = SKILL_NAME;
/** Names that are OtherBench's or Claude Code's own to act on: a file of that name is never a command. */
export const RESERVED_COMMANDS: readonly string[] = ['clear', 'reset', 'new', 'compact', 'login', 'logout'];
/** The largest command file read. */
export const MAX_COMMAND_FILE_BYTES = 100 * 1024;
/** The longest message a command may make. */
export const MAX_FILLED_COMMAND = 200_000;
const MAX_ARGUMENT_HINT = 100;
const PLACE = '$ARGUMENTS';

/**
 * A command file: a header with a `description` and maybe an `argument-hint`, then the instructions. `name` is the
 * file's, without `.md`. `level` is 'machine'; the server sets a project's.
 */
export function parseCommandFile(name: string, text: string): Command | { problem: string } {
  if (!COMMAND_NAME.test(name)) return { problem: 'Its name is not allowed: use lower case letters, digits and hyphens, 64 at most.' };
  if (RESERVED_COMMANDS.includes(name)) return { problem: `/${name} already means something else, so it can't be a command here.` };
  const found = readHeader(text);
  if (found === null) return { problem: 'It has no header between two "---" lines.' };
  const description = cardLine(found.values.get('description'), MAX_SKILL_DESCRIPTION);
  if (description === '') return { problem: 'It has no description in its header.' };
  const instructions = found.body.trim();
  if (instructions === '') return { problem: 'There are no instructions after its header.' };
  return { name, description, argumentHint: cardLine(found.values.get('argument-hint'), MAX_ARGUMENT_HINT), instructions, level: 'machine' };
}

/** The line in front of a filled-in command. With it the text doesn't start with a `/`, so Claude Code never reads it as a command of its own. */
const markerOf = (name: string): string => `[Command /${name}]\n`;

/** What is sent for `/name args`: `args` as typed at each `$ARGUMENTS`, or at the end when there is none. */
export function fillCommand(c: Command, args: string): string {
  const pieces = c.instructions.split(PLACE);
  const text = pieces.length > 1 ? pieces.join(args) : args === '' ? c.instructions : `${c.instructions}\n\n${args}`;
  return markerOf(c.name) + text;
}

/** How long `fillCommand` would be, without making it. */
export function filledLength(c: Command, args: string): number {
  const places = c.instructions.split(PLACE).length - 1;
  return markerOf(c.name).length + c.instructions.length + (places > 0 ? places * (args.length - PLACE.length) : args === '' ? 0 : args.length + 2);
}

/** The command name typed text starts with (lower case) and what follows it, or null: a path, a plugin's `/a:b` and a reserved name are none. */
export function typedCommand(text: string): { name: string; args: string } | null {
  const found = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const name = found?.[1]?.toLowerCase() ?? '';
  return COMMAND_NAME.test(name) && !RESERVED_COMMANDS.includes(name) ? { name, args: found?.[2] ?? '' } : null;
}

/**
 * The command a stored text part was made from, or null. Only this field makes a message a command, and only the
 * server sets it: the same words typed by hand, or written by an AI, are just text.
 */
export function commandOf(part: Part): { name: string; args: string } | null {
  const command: unknown = part.type === 'text' ? part.command : undefined;
  if (typeof command !== 'object' || command === null) return null;
  const { name, args } = command as Record<string, unknown>;
  return typeof name === 'string' && COMMAND_NAME.test(name) && typeof args === 'string' ? { name, args } : null;
}

/** The texts of a message as the user typed them: `/release v1`, not what it was filled in to. */
export function typedTexts(parts: readonly Part[]): string[] {
  return parts.flatMap((part) => {
    if (part.type !== 'text') return [];
    const command = commandOf(part);
    return [command ? `/${command.name}${command.args === '' ? '' : ` ${command.args}`}` : part.text];
  });
}

/** What a search looks through in a message: a command by what was typed as well as by what it was filled in to. */
export function searchableTexts(parts: readonly Part[]): string[] {
  return parts.flatMap((part) => (part.type !== 'text' ? [] : commandOf(part) ? [...typedTexts([part]), filledTextOf(part)] : [part.text]));
}

/** What a command was filled in to, without the line OtherBench puts in front. */
export function filledTextOf(part: Extract<Part, { type: 'text' }>): string {
  const command = commandOf(part);
  const marker = command ? markerOf(command.name) : '';
  return part.text.startsWith(marker) ? part.text.slice(marker.length) : part.text;
}
