import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { isReleaseCommandApproved, releaseCommandHash, releaseCommandProblem, type ReleaseCommand, type ReleaseCommandFields } from '@otherbench/core/domain/release-commands.js';
import type { Container } from '../container.js';
import { readJsonBody } from '../validation.js';

/**
 * Release commands (docs/features/release-commands.md), saved and approved per app at this machine:
 *
 *   GET    /api/release-commands?appId=   the app's commands, each with its hash and whether it is approved
 *   POST   /api/release-commands          { appId, name, purpose, place, command, subfolder?, timeoutMinutes?, optional?, avd? }
 *   PATCH  /api/release-commands/:id      any of those but appId (a change of what runs needs approving again)
 *   POST   /api/release-commands/:id/approve  { hash }: approves exactly what the page showed, or 409 if it changed
 *   DELETE /api/release-commands/:id
 *
 * Every change only from this machine itself, never from a paired one or the remote listener, and never forwarded.
 */
export function releaseCommandsRoutes(container: Container): Hono {
  const app = new Hono();
  const store = (): Container['store']['releaseCommands'] => container.store.releaseCommands;
  const here = (c: Context): void => {
    if (!(container.atThisMachine?.(c) ?? false)) throw new HTTPException(403, { message: 'Release commands can only be seen or changed at this machine.' });
  };
  const view = (r: ReleaseCommand) => ({ ...r, hash: releaseCommandHash(r), approved: isReleaseCommandApproved(r) });
  const found = (id: string): ReleaseCommand => {
    const r = store().get(id);
    if (!r) throw new HTTPException(404, { message: 'There is no such release command.' });
    return r;
  };

  // Read only at this machine too: a command's text may hold something the user wouldn't want another machine to see.
  app.get('/', (c) => {
    here(c);
    const appId = c.req.query('appId');
    return c.json({ commands: store().list(appId || undefined).map(view) });
  });

  app.post('/', async (c) => {
    here(c);
    const b = (await readJsonBody(c));
    const appId = b['appId'];
    if (typeof appId !== 'string' || !container.store.apps.get(appId)) throw new HTTPException(400, { message: 'There is no such app on this machine.' });
    const fields = { appId, name: b['name'], purpose: b['purpose'], place: b['place'], command: b['command'], subfolder: b['subfolder'] ?? '', timeoutMinutes: b['timeoutMinutes'] ?? 20, optional: b['optional'] ?? false, avd: b['avd'] ?? '' } as ReleaseCommandFields;
    const problem = releaseCommandProblem(fields);
    if (problem !== null) throw new HTTPException(400, { message: problem });
    return c.json({ command: view(store().create(randomUUID(), { ...fields, name: fields.name.trim() })) }, 201);
  });

  app.patch('/:id', async (c) => {
    here(c);
    const cur = found(c.req.param('id'));
    const b = (await readJsonBody(c));
    if (b['appId'] !== undefined && b['appId'] !== cur.appId) throw new HTTPException(400, { message: "A command can't be moved to another app." });
    const patch: Partial<Omit<ReleaseCommandFields, 'appId'>> = {};
    for (const k of ['name', 'purpose', 'place', 'command', 'subfolder', 'timeoutMinutes', 'optional', 'avd'] as const) if (b[k] !== undefined) (patch as Record<string, unknown>)[k] = b[k];
    const problem = releaseCommandProblem({ ...cur, ...patch });
    if (problem !== null) throw new HTTPException(400, { message: problem });
    return c.json({ command: view(store().update(cur.id, patch)) });
  });

  app.post('/:id/approve', async (c) => {
    here(c);
    found(c.req.param('id'));
    const b = (await readJsonBody(c));
    const hash = b['hash'];
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new HTTPException(400, { message: 'Approve with the hash the page showed.' });
    const r = store().approve(c.req.param('id'), hash);
    if (!r) throw new HTTPException(409, { message: 'The command changed after the page showed it. Look at it again before approving.' });
    return c.json({ command: view(r) });
  });

  app.delete('/:id', (c) => {
    here(c);
    store().delete(found(c.req.param('id')).id);
    return c.json({ ok: true });
  });

  return app;
}
