import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { isGiteaHost } from '@otherbench/core/domain/gitea.js';
import type { App } from '@otherbench/core/ports/store.js';
import type { AppGiteaInfo } from '@otherbench/core/types/code.js';
import type { Container } from '../container.js';
import { appGitea, giteaHosts, giteaOf, giteaToken, removeGiteaToken, saveGiteaToken } from '../code/gitea.js';
import { codeCall } from '../code/route-errors.js';
import { readJsonBody } from '../validation.js';
import { getAppOrThrow } from './apps.js';

/**
 * Gitea (and Forgejo) in the Git tab: issues and pull requests for an app
 * whose repo is on such a server, and the access token each host needs.
 *
 * As the Git tab's other routes, these are USER actions on the authed API,
 * never model tools and never on the peer listener: a paired machine can't
 * read or use a token saved here. A token is write-only from the UI's side:
 * it can be saved and removed, and no route ever answers with one.
 *
 * A host is called only when this machine has a token saved for exactly that
 * host (code/gitea.ts), so an app's remotes arriving by sync can't make the
 * server call a host the user hasn't chosen.
 */

function numberOf(raw: string): number {
  const n = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n <= 0) throw new HTTPException(400, { message: `"${raw}" is not an issue or pull request number.` });
  return n;
}

function stateOf(raw: string | undefined): 'open' | 'closed' {
  const state = raw ?? 'open';
  if (state !== 'open' && state !== 'closed') throw new HTTPException(400, { message: '"state" must be "open" or "closed".' });
  return state;
}

/** `/api/gitea`: the hosts this machine holds a token for. */
export function giteaRoutes(container: Container): Hono {
  const app = new Hono();

  app.get('/hosts', (c) => c.json(giteaHosts(container)));

  app.delete('/hosts/:host', async (c) => {
    const host = c.req.param('host').toLowerCase();
    if (!isGiteaHost(host)) throw new HTTPException(400, { message: `"${host}" is not a host.` });
    await removeGiteaToken(container, host);
    return c.body(null, 204);
  });

  return app;
}

/** Under `/api/apps/:id/gitea`. */
export function appGiteaRoutes(container: Container): Hono {
  const app = new Hono();
  const appOf = (id: string): App => getAppOrThrow(container, id);

  /** The app's repo on a Gitea server and its token for this machine; a 409 `gitea-no-token` when it has none to ask with, a 404 when the app isn't on one at all. */
  async function ready(id: string): Promise<{ info: AppGiteaInfo; token: string }> {
    const info = await appGitea(container, appOf(id));
    if (!info) throw new HTTPException(404, { message: "This app's repository isn't on a Gitea server." });
    return { info, token: await giteaToken(container, info.host) };
  }

  /** Where the app's repo is on a Gitea server and whether this machine has a token for it; `null` when it isn't on one. */
  app.get('/:id/gitea', async (c) => c.json(await appGitea(container, appOf(c.req.param('id')))));

  /**
   * Saves an access token for the app's Gitea host, after the server has confirmed whose it is. `host` is the host
   * the card named when the token was typed: the app's remotes can change under an open card (a paired machine's
   * edit arriving by sync), and the token must never be checked against, and so sent to, a host the user didn't see.
   * A request whose host is no longer the app's is refused before anything is sent anywhere.
   */
  app.put('/:id/gitea/token', async (c) => {
    const info = await appGitea(container, appOf(c.req.param('id')));
    if (!info) throw new HTTPException(404, { message: "This app's repository isn't on a Gitea server." });
    const { token, host } = (await readJsonBody(c)) as { token?: unknown; host?: unknown };
    if (typeof host !== 'string' || host === '') throw new HTTPException(400, { message: '"host" is required: the server the token is for.' });
    if (host !== info.host) {
      throw new HTTPException(409, { message: `This app's repository is now on ${info.host}, not ${host}. Nothing was sent or saved. Look again before saving a token.` });
    }
    if (typeof token !== 'string' || token.trim() === '' || token.length > 512 || /[\0-\x20\x7f]/.test(token.trim())) {
      throw new HTTPException(400, { message: '"token" must be the access token, with no spaces in it.' });
    }
    const saved = await codeCall(() => saveGiteaToken(container, info.host, token.trim()));
    return c.json({ ...info, hasToken: true, login: saved.login });
  });

  app.delete('/:id/gitea/token', async (c) => {
    const info = await appGitea(container, appOf(c.req.param('id')));
    if (info) await removeGiteaToken(container, info.host);
    return c.body(null, 204);
  });

  app.get('/:id/gitea/issues', async (c) => {
    const { info, token } = await ready(c.req.param('id'));
    const state = stateOf(c.req.query('state'));
    return c.json({ repo: `${info.owner}/${info.repo}`, issues: await codeCall(() => giteaOf(container).issues(info, token, state)) });
  });

  app.get('/:id/gitea/issues/:n', async (c) => {
    const { info, token } = await ready(c.req.param('id'));
    const n = numberOf(c.req.param('n'));
    return c.json(await codeCall(() => giteaOf(container).issue(info, token, n)));
  });

  app.get('/:id/gitea/pulls', async (c) => {
    const { info, token } = await ready(c.req.param('id'));
    const state = stateOf(c.req.query('state'));
    return c.json({ repo: `${info.owner}/${info.repo}`, pulls: await codeCall(() => giteaOf(container).pulls(info, token, state)) });
  });

  app.get('/:id/gitea/pulls/:n', async (c) => {
    const { info, token } = await ready(c.req.param('id'));
    const n = numberOf(c.req.param('n'));
    return c.json(await codeCall(() => giteaOf(container).pull(info, token, n)));
  });

  /** A comment on an issue or a pull request: they share numbers and a conversation. */
  app.post('/:id/gitea/issues/:n/comment', async (c) => {
    const { info, token } = await ready(c.req.param('id'));
    const n = numberOf(c.req.param('n'));
    const body = ((await readJsonBody(c)) as { body?: unknown }).body;
    if (typeof body !== 'string' || body.trim() === '') throw new HTTPException(400, { message: '"body" is required: write the comment first.' });
    if (body.length > 60_000) throw new HTTPException(400, { message: '"body" is too long (at most 60000 characters).' });
    await codeCall(() => giteaOf(container).comment(info, token, n, body));
    return c.body(null, 204);
  });

  return app;
}
