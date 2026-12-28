import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { SetupChange } from '@otherbench/core/ports/store.js';
import type { Container } from '../container.js';
import { SetupAnswerError, type SetupWatchService } from '../shared/setup-watch.js';
import { readJsonBody } from '../validation.js';
import { workspaceResolver } from '../workspace-view.js';

/**
 * Setup files a command changed, and the card's Keep and Undo (docs/features/setup-changes.md). A chat's list also has
 * what waits in its folder from any other chat, deleted ones included, so whatever holds Claude Code back can be
 * answered where it was refused. The chat-scoped routes are forwarded to the machine the chat runs on
 * (peer/forward.ts), so the card works from either machine.
 */
export function setupChangesRoutes(container: Container): Hono {
  const app = new Hono();

  const watch = (): SetupWatchService => {
    if (!container.setupWatch) throw new HTTPException(503, { message: 'Watching setup files is not available.' });
    return container.setupWatch;
  };

  const changesOf = (c: Context): SetupChange[] => {
    const id = c.req.param('id')!;
    const chat = container.store.chats.get(id);
    if (!chat) throw new HTTPException(404, { message: `Chat "${id}" not found.` });
    const workspace = workspaceResolver(container)(chat.workspace);
    return watch().waitingFor(id, container.store.jobChats.folderFor(id) ?? (workspace.status === 'ok' ? workspace.root : null));
  };

  app.get('/chats/:id/setup-changes', async (c) => c.json({ changes: await Promise.all(changesOf(c).map((change) => watch().view(change))) }));

  app.get('/setup-changes/waiting', (c) => {
    const chats: Record<string, number> = {};
    for (const [chatId, since] of watch().waitingSince()) chats[chatId] = Math.min(chats[chatId] ?? since, since);
    return c.json({ chats });
  });

  app.post('/chats/:id/setup-changes/:changeId', async (c) => {
    const body = (await readJsonBody(c)) as { keep?: unknown } | null;
    if (typeof body?.keep !== 'boolean') throw new HTTPException(400, { message: '"keep" must be true or false.' });
    const id = c.req.param('changeId');
    if (!changesOf(c).some((change) => change.id === id)) return c.json({ error: 'This has been answered already.' }, 409);
    try {
      await watch().answer(id, body.keep);
    } catch (err) {
      if (err instanceof SetupAnswerError) return c.json({ error: err.message }, 409);
      throw err;
    }
    return c.body(null, 204);
  });

  return app;
}
