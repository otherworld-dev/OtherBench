import type { CommandRow } from '@otherbench/core/domain/context-lines.js';
import type { ResolvedProfile } from '@otherbench/core/types/config.js';
import type { Container } from './container.js';
import { workspaceResolver } from './workspace-view.js';

/** How long an engine has to say which commands it has. */
export const COMMANDS_TIMEOUT_MS = 3000;

/** The engine's command rows for a chat, or a rejection after `ms`. */
function withTimeout(list: Promise<CommandRow[]>, ms: number): Promise<CommandRow[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No command list after ${ms} ms.`)), ms);
  });
  return Promise.race([list, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The commands chat `chatId`'s engine reports for `profile` (none for a
 * profile that isn't Claude Code's). Rejects when it can't say within
 * `COMMANDS_TIMEOUT_MS`.
 */
export async function engineCommands(container: Container, chatId: string, profile: ResolvedProfile): Promise<CommandRow[]> {
  const chat = container.store.chats.get(chatId);
  if (!chat || !container.engine.listCommands) return [];
  const status = workspaceResolver(container)(chat.workspace);
  const workspaceRoot = status.status === 'ok' ? status.root : null;
  return withTimeout(container.engine.listCommands({ chatId, profile, workspaceRoot }), COMMANDS_TIMEOUT_MS);
}
