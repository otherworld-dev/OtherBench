import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { OWN_COMMANDS } from '@otherbench/core/domain/context-lines.js';
import { engineTraits } from '@otherbench/core/domain/engine-traits.js';
import type { Container } from '../container.js';
import { engineCommands } from '../engine-commands.js';
import { chatCommandRows } from '../library/chat-commands.js';
import { resolveProfile } from '../profile-resolution.js';

/** Shown under the menu when the engine's commands couldn't be had. */
export const COMMANDS_WARNING = "Couldn't load this chat's own commands.";

/**
 * `GET /chats/:id/commands?profileId=<id>` (spec 2026-10-17-claude-slash-commands):
 * the slash menu for a chat: OtherBench's own commands (/clear and /compact,
 * only where Claude Code holds the conversation), the library's, a project's
 * first (docs/features/skills-and-commands.md), then those its engine reports (a
 * Claude Code chat's skills and allowed built-ins). The profile defaults to
 * the chat's. When the engine can't say in time, or fails, the menu is without
 * its commands and has a warning. `unknown`: Claude Code is to answer and can't
 * list its own yet, so a name that isn't there may still be one.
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
      // Claude Code has nothing to say before its first reply in a chat, which isn't the same as having none.
      const unknown = rows.length === 0 && connection !== null && engineTraits(connection).engine === 'claude_code';
      return c.json({ commands: [...ours, ...rows.filter((row) => !taken.has(row.name.toLowerCase()))], ...(unknown ? { unknown } : {}) });
    } catch (err) {
      console.warn(`[otherbench-server] could not list chat ${chatId}'s commands:`, err instanceof Error ? err.message : err);
      return c.json({ commands: ours, warning: COMMANDS_WARNING });
    }
  });

  return app;
}
