import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Container } from '../container.js';
import { SETUP_RUNNING_MESSAGE, SetupAnswerError, type SetupWatchService } from '../shared/setup-watch.js';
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

  /** The chat's folder on this machine; null when it has none. */
  const folderOf = (c: Context): string | null => {
    const id = c.req.param('id')!;
    const chat = container.store.chats.get(id);
    if (!chat) throw new HTTPException(404, { message: `Chat "${id}" not found.` });
    const workspace = workspaceResolver(container)(chat.workspace);
    return container.store.jobChats.folderFor(id) ?? (workspace.status === 'ok' ? workspace.root : null);
  };

  app.get('/chats/:id/setup-changes', async (c) => {
    const id = c.req.param('id');
    const folder = folderOf(c);
    // First: looking at a running one can turn it into a waiting one.
    const running = await watch().runningFor(id, folder);
    const waiting = watch().waitingFor(id, folder);
    const listed = new Set(waiting.map((change) => change.id));
    const changes = [...waiting, ...running.filter((change) => !listed.has(change.id))];
    return c.json({ changes: await Promise.all(changes.map((change) => watch().view(change))) });
  });

  app.get('/setup-changes/waiting', (c) => {
    const chats: Record<string, number> = {};
    for (const [chatId, since] of watch().waitingSince()) chats[chatId] = Math.min(chats[chatId] ?? since, since);
    return c.json({ chats });
  });

  app.post('/chats/:id/setup-changes/:changeId', async (c) => {
    const body = (await readJsonBody(c)) as { keep?: unknown; version?: unknown } | null;
    if (typeof body?.keep !== 'boolean') throw new HTTPException(400, { message: '"keep" must be true or false.' });
    // Which state of the files the answer is for: without it, it could be for one nobody was shown.
    const { keep, version } = body;
    if (typeof version !== 'string' || version === '') throw new HTTPException(400, { message: '"version" must be the version of the change that was shown.' });
    const id = c.req.param('changeId');
    if (!watch().waitingFor(c.req.param('id'), folderOf(c)).some((change) => change.id === id)) {
      return c.json({ error: watch().isRunning(id) ? SETUP_RUNNING_MESSAGE : 'This has been answered already.' }, 409);
    }
    try {
      await watch().answer(id, keep, version);
    } catch (err) {
      if (err instanceof SetupAnswerError) return c.json({ error: err.message }, 409);
      throw err;
    }
    return c.body(null, 204);
  });

  return app;
}
