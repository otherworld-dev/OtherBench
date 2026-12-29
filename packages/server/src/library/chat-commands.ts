import { chatLockOf } from '@otherbench/core/domain/chat-lock.js';
import { fillCommand, filledLength, MAX_FILLED_COMMAND, typedCommand } from '@otherbench/core/domain/commands.js';
import type { CommandRow } from '@otherbench/core/domain/context-lines.js';
import type { Part } from '@otherbench/core/types/messages.js';
import type { Container } from '../container.js';
import { workspaceResolver } from '../workspace-view.js';

/**
 * The folder whose project commands a chat may use beside this machine's (null: only this machine's), or undefined for
 * a chat that has no commands at all: a job, a guided chat, and one locked in a way this version doesn't know.
 */
function projectOf(container: Container, chatId: string): string | null | undefined {
  const chat = container.store.chats.get(chatId);
  const lock = chatLockOf(chat?.locked);
  if (!chat || (lock !== null && lock.kind !== 'incognito') || container.store.jobChats.folderFor(chatId) !== null || container.store.guidedChats.get(chatId) !== null) return undefined;
  const workspace = workspaceResolver(container)(chat.workspace);
  return workspace.status === 'ok' ? workspace.root : null;
}

/** The library's commands a chat's `/` menu lists: its project's first, then this machine's. */
export async function chatCommandRows(container: Container, chatId: string): Promise<CommandRow[]> {
  const root = projectOf(container, chatId);
  if (root === undefined || !container.commands) return [];
  const { commands } = await container.commands.list(root);
  return commands.map(({ name, description, argumentHint, level }) => ({ name, description, argumentHint, aliases: [], library: level }));
}

/** The command typed text is in this chat, and what was typed after it; `refused` in words when it can't be used. Null for ordinary text. */
export async function typedChatCommand(container: Container, chatId: string, text: string): Promise<{ fill: () => string; name: string; args: string } | { refused: string } | null> {
  const typed = typedCommand(text);
  const root = typed === null || !container.commands ? undefined : projectOf(container, chatId);
  if (typed === null || root === undefined) return null;
  const command = await container.commands!.find(root, typed.name);
  if (command === null || 'refused' in command) return command;
  if (filledLength(command, typed.args) > MAX_FILLED_COMMAND) return { refused: `/${typed.name} makes a message over ${MAX_FILLED_COMMAND.toLocaleString('en-GB')} characters with that text. Send less with it.` };
  return { ...typed, fill: () => fillCommand(command, typed.args) };
}

/**
 * A message as it is stored and sent: one that is a command here becomes the command's text, with what was typed kept
 * beside it. Only for what the user sends (routes/turns.ts): never for a schedule, an add-on or another chat's message.
 */
export async function withCommandFilled(container: Container, chatId: string, parts: Part[]): Promise<Part[] | { refused: string }> {
  const texts = parts.flatMap((part) => (part.type === 'text' ? [part.text] : []));
  const command = await typedChatCommand(container, chatId, texts.join('\n'));
  if (command === null || 'refused' in command) return command ?? parts;
  const filled: Part = { type: 'text', text: command.fill(), command: { name: command.name, args: command.args } };
  const at = parts.findIndex((part) => part.type === 'text');
  return parts.flatMap((part, i): Part[] => (part.type !== 'text' ? [part] : i === at ? [filled] : []));
}
