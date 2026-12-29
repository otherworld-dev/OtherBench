/**
 * Commands (docs/superpowers spec 2026-12-26-switchable-engines-design, 6.3): a Markdown file whose text is sent when
 * the user types `/name`, the same for every AI. A command only adds text: it approves nothing and runs nothing. Pure
 * (no Node imports): the server reads the files and fills one in just before a turn starts.
 */
import type { Part } from '../types/messages.js';
import { cardLine, isWellFormedText } from './card-text.js';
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
export const MAX_ARGUMENT_HINT = 100;
const PLACE = '$ARGUMENTS';

/**
 * Claude Code's own commands people know. In a chat a command of the same name here is used instead of Claude Code's
 * (the server knows the user's own too), which whoever makes one is told.
 */
export const CLAUDE_COMMAND_NAMES: readonly string[] = ['init', 'review', 'code-review', 'context', 'security-review', 'simplify', 'loop', 'schedule', 'debug', 'batch', 'help', 'model', 'config', 'memory', 'mcp', 'agents', 'hooks', 'permissions', 'usage', 'cost', 'status', 'doctor', 'resume'];

/** Notes about a commands folder, and what Windows keeps for its devices with any ending. */
const NO_FILE_NAMES = /^(?:readme|con|prn|aux|nul|com\d|lpt\d)$/;

/** Why a command can't have this name, or null when it can. */
export function commandNameProblem(name: string): string | null {
  if (!COMMAND_NAME.test(name)) return 'Its name is not allowed: use lower case letters, digits and hyphens, 64 at most.';
  if (RESERVED_COMMANDS.includes(name)) return `/${name} already means something else, so it can't be a command here.`;
  return NO_FILE_NAMES.test(name) ? `"${name}" can't be used as a command's name.` : null;
}

/**
 * A command file: a header with a `description` and maybe an `argument-hint`, then the instructions. `name` is the
 * file's, without `.md`. `level` is 'machine'; the server sets a project's.
 */
export function parseCommandFile(name: string, text: string): Command | { problem: string } {
  const problem = commandNameProblem(name);
  if (problem !== null) return { problem };
  const found = readHeader(text);
  if (found === null) return { problem: 'It has no header between two "---" lines.' };
  const description = cardLine(found.values.get('description'), MAX_SKILL_DESCRIPTION);
  if (description === '') return { problem: 'It has no description in its header.' };
  const instructions = found.body.trim();
  if (instructions === '') return { problem: 'There are no instructions after its header.' };
  return { name, description, argumentHint: cardLine(found.values.get('argument-hint'), MAX_ARGUMENT_HINT), instructions, level: 'machine' };
}

/** What makes up a command on this machine. */
export type CommandDraft = Omit<Command, 'level'>;

/** A draft as it would be saved (one clean line each, line ends as `\n`, no space around), or why it can't be, in words. */
export function checkCommandDraft(draft: Record<keyof CommandDraft, unknown>): CommandDraft | { problem: string } {
  const { name, description, argumentHint, instructions } = draft;
  if (typeof name !== 'string' || typeof description !== 'string' || typeof argumentHint !== 'string' || typeof instructions !== 'string') return { problem: 'A command needs a name, a description and instructions, all text.' };
  const problem = commandNameProblem(name);
  if (problem !== null) return { problem };
  const line = (text: string): string => cardLine(text, Number.POSITIVE_INFINITY);
  const clean: CommandDraft = { name, description: line(description), argumentHint: line(argumentHint), instructions: instructions.replace(/\r\n?/g, '\n').trim() };
  if (clean.description === '') return { problem: 'It needs a description.' };
  if (Array.from(clean.description).length > MAX_SKILL_DESCRIPTION) return { problem: `Its description can be at most ${MAX_SKILL_DESCRIPTION} characters.` };
  if (Array.from(clean.argumentHint).length > MAX_ARGUMENT_HINT) return { problem: `Its argument hint can be at most ${MAX_ARGUMENT_HINT} characters.` };
  if (clean.instructions === '') return { problem: 'It needs instructions.' };
  if (!isWellFormedText(clean.instructions) || clean.instructions.includes('\0')) return { problem: "Its instructions have characters that can't be saved." };
  if (new TextEncoder().encode(commandFileText(clean)).length > MAX_COMMAND_FILE_BYTES) return { problem: `It is too long: a command can be at most ${MAX_COMMAND_FILE_BYTES / 1024} KB.` };
  return clean;
}

/** A command's file. Given the file it replaces, its header keeps the lines OtherBench doesn't use (`allowed-tools`, a comment). */
export function commandFileText(c: CommandDraft, was?: string): string {
  // Always quoted, so nothing in them is read as anything else.
  const quoted = (text: string): string => `"${text.replace(/[\\"]/g, '\\$&')}"`;
  const header = [`description: ${quoted(c.description)}`, ...(c.argumentHint === '' ? [] : [`argument-hint: ${quoted(c.argumentHint)}`]), ...(was === undefined ? [] : otherHeaderLines(was))];
  return `---\n${header.join('\n')}\n---\n${c.instructions}\n`;
}

/** A header's lines but for the description and the hint, each with its lines below, as `readHeader` divides them. */
function otherHeaderLines(text: string): string[] {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const end = lines[0]?.trimEnd() === '---' ? lines.findIndex((line, i) => i > 0 && line.trimEnd() === '---') : -1;
  const kept: string[] = [];
  let ours = false;
  for (const line of lines.slice(1, Math.max(end, 1))) {
    if (!/^(?:[ \t]|$)/.test(line)) ours = /^(["']?)(?:description|argument-hint)\1[ \t]*:(?=[ \t]|$)/.test(line);
    if (!ours) kept.push(line);
  }
  return kept;
}

/** Whether a command's file has header lines OtherBench doesn't use, which a proposal saved in its place drops. */
export const hasOtherHeaderLines = (text: string): boolean => otherHeaderLines(text).some((line) => line.trim() !== '');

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
