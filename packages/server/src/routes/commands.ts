import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { OWN_COMMANDS, type CommandRow } from '@otherbench/core/domain/context-lines.js';
import { engineTraits } from '@otherbench/core/domain/engine-traits.js';
import type { ResolvedProfile } from '@otherbench/core/types/config.js';
import type { Container } from '../container.js';
import { chatCommandRows } from '../library/chat-commands.js';
import { resolveProfile } from '../profile-resolution.js';
import { workspaceResolver } from '../workspace-view.js';

/** How long the menu waits for the engine's own commands before showing OtherBench's alone. */
export const COMMANDS_TIMEOUT_MS = 3000;

/** Shown under the menu when the engine's commands couldn't be had. */
export const COMMANDS_WARNING = "Couldn't load this chat's own commands.";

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

/**
 * `GET /chats/:id/commands?profileId=<id>` (spec 2026-10-17-claude-slash-commands):
 * the slash menu for a chat: OtherBench's own commands (/clear and /compact,
 * only where Claude Code holds the conversation), the library's, a project's
 * first (docs/features/shared-rules.md), then those its engine reports (a
 * Claude Code chat's skills and allowed built-ins). The profile defaults to
 * the chat's. When the engine can't say in time, or fails, the menu is without
 * its commands and has a warning.
 */
export function commandsRoutes(container: Container): Hono {
  const app = new Hono();

  app.get('/chats/:id/commands', async (c) => {
    const chatId = c.req.param('id');
    const chat = container.store.chats.get(chatId);
    if (!chat) throw new HTTPException(404, { message: `Chat "${chatId}" not found.` });
    const profileId = c.req.query('profileId') || chat.profileId;
    const profile = profileId ? container.store.profiles.get(profileId) : null;
    if (!profileId || !profile) throw new HTTPException(404, { message: `Profile "${profileId ?? ''}" not found.` });

    const connection = container.store.connections.get(profile.connectionId);
    const ours = [...(connection && engineTraits(connection).compactsItself ? OWN_COMMANDS : []), ...(await chatCommandRows(container, chatId))];
    const taken = new Set(ours.map((row) => row.name));
    try {
      const rows = await engineCommands(container, chatId, await resolveProfile(container, profileId));
      return c.json({ commands: [...ours, ...rows.filter((row) => !taken.has(row.name.toLowerCase()))] });
    } catch (err) {
      console.warn(`[otherbench-server] could not list chat ${chatId}'s commands:`, err instanceof Error ? err.message : err);
      return c.json({ commands: ours, warning: COMMANDS_WARNING });
    }
  });

  return app;
}
