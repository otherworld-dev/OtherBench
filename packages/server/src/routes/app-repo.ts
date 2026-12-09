import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { pickCloneRemote, usableRemotes } from '@otherbench/core/domain/app-remotes.js';
import { containPath } from '@otherbench/core/domain/paths.js';
import { joinSubpath, samePath } from '@otherbench/core/domain/workspace.js';
import type { App } from '@otherbench/core/ports/store.js';
import type { Container } from '../container.js';
import { cancelClone, isCloning, recordRemotes, remoteOpts, repoState, splitLastSegment, whileCloning } from '../code/app-repo.js';
import { git } from '../code/git.js';
import { CodeRouteError, codeCall } from '../code/route-errors.js';
import { readJsonBody } from '../validation.js';
import { appView, workspaceResolver } from '../workspace-view.js';
import { appRootOrThrow, getAppOrThrow, githubOf, moveAppChats } from './apps.js';

/**
 * App repos and the Git tab (spec 2026-12-08-git-tab-design), under
 * `/api/apps/:id/`: the app's stored remotes against its folder here, setting
 * that folder up (clone, init, fixing remotes), and the tab's reads and
 * actions (log, stats, fetch, pull requests, discussions).
 *
 * As in routes/apps.ts, every route is a USER action on a server route: none
 * is a model tool, none passes the PermissionBroker, and this router is
 * mounted only on the authed API, never on the peer listener, so a paired
 * machine can't clone, push or merge through this one.
 *
 * Nothing from a request reaches a command line as anything but a checked
 * argv value: a remote is one the app stores and `usableRemotes` passes, a
 * commit is a hex hash, a branch name and a title are checked in the gh
 * service, and every text body goes on stdin. A clone's target is contained
 * to the location or folder it is meant to land in.
 */

interface CloneBody {
  locationPath?: unknown;
  parentPath?: unknown;
}

function numberOf(raw: string, what: string): number {
  // Up to 15 digits: a workflow run's id is past the nine an issue number fits in, and still a safe integer.
  const n = /^\d{1,15}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n <= 0) throw new HTTPException(400, { message: `"${raw}" is not ${what} number.` });
  return n;
}

function stateOf(raw: string | undefined): 'open' | 'closed' {
  const state = raw ?? 'open';
  if (state !== 'open' && state !== 'closed') throw new HTTPException(400, { message: '"state" must be "open" or "closed".' });
  return state;
}

function requireText(value: unknown, field: string, max: number, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && value.trim() === '')) throw new HTTPException(400, { message: `"${field}" is required.` });
  if (value.length > max) throw new HTTPException(400, { message: `"${field}" is too long (at most ${max} characters).` });
  if (value.includes('\0')) throw new HTTPException(400, { message: `"${field}" cannot contain a NUL character.` });
  return value;
}

/** An absolute path to a folder that exists on this machine, from a body. */
async function existingFolder(value: unknown, field: string): Promise<string> {
  if (typeof value !== 'string' || value.includes('\0') || !isAbsolute(value.trim())) {
    throw new HTTPException(400, { message: `"${field}" must be the absolute path of a folder on this machine.` });
  }
  const path = resolve(value.trim());
  try {
    if (!(await stat(path)).isDirectory()) throw new HTTPException(400, { message: `"${path}" is not a folder.` });
  } catch (err) {
    if (err instanceof HTTPException) throw err;
    throw new HTTPException(400, { message: `There is no folder at "${path}".` });
  }
  return path;
}

/** `target` must be inside `root`; a clone never lands outside the place it was meant for. */
function containedTarget(root: string, target: string): string {
  try {
    containPath(root, target);
  } catch {
    throw new CodeRouteError(400, 'bad-path', `"${target}" is outside ${root}.`);
  }
  return target;
}

function githubRepoOrThrow(app: App): string {
  if (app.githubRepo === null) throw new CodeRouteError(409, 'no-github-repo', "This app has no GitHub repository set. Add one in the app's settings.");
  return app.githubRepo;
}

/** A location this machine and `nodeId` could share for a folder kept at `parent` there: one that already says so. */
function locationAt(container: Container, nodeId: string, parent: string): string | null {
  for (const p of container.store.locations.allPaths()) {
    if (p.nodeId === nodeId && samePath(p.path, parent)) return p.locationId;
  }
  return null;
}

function freeLocationName(container: Container, wanted: string): string {
  const taken = new Set(container.store.locations.list().map((l) => l.name.toLowerCase()));
  const base = wanted.trim().slice(0, 60) || 'Code';
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base} (${i})`.toLowerCase())) return `${base} (${i})`;
}

/**
 * Where a clone of `app` lands on this machine, and what to write once it has: nothing for a folder that already
 * resolves here; this machine's path for the app's location; or, for a folder bound to another machine, a location
 * both machines share, so the app resolves on both and the other machine's path is never overwritten.
 */
async function cloneTarget(container: Container, app: App, body: CloneBody): Promise<{ target: string; after: () => App }> {
  const self = container.store.nodes.self().id;
  const ws = app.workspace;
  const status = workspaceResolver(container)(ws);
  if (ws === null || status.status === 'none') throw new CodeRouteError(409, 'not-on-this-machine', 'This app has no folder.');

  if (status.status === 'ok' || status.reason === 'missing') {
    const target = status.status === 'ok' ? status.root : status.hint?.path;
    if (!target) throw new CodeRouteError(409, 'not-on-this-machine', "This app's folder isn't on this machine.");
    if (ws.kind === 'location') {
      // Only a folder this machine was told about here: a paired machine can fill in this machine's path for a
      // location that has none, and a clone must not land wherever a synced row says.
      const here = container.store.locations.pathsSetHere(self).find((p) => p.locationId === ws.locationId);
      if (!here) {
        throw new CodeRouteError(409, 'not-on-this-machine', "This app's location was given its folder on this machine by another machine. Set it once in Settings → Locations here, then clone.");
      }
      containedTarget(here.path, target);
    }
    return { target, after: () => app };
  }

  if (status.reason === 'no-location-path' && ws.kind === 'location') {
    const locationId = ws.locationId;
    if (!container.store.locations.get(locationId)) throw new CodeRouteError(409, 'not-on-this-machine', "This app's location no longer exists.");
    const root = await existingFolder(body.locationPath, 'locationPath');
    const target = containedTarget(root, joinSubpath(root, ws.subpath));
    return {
      target,
      after: () => {
        container.store.locations.setPath({ locationId, nodeId: self, path: root });
        return app;
      },
    };
  }

  if (status.reason === 'other-machine' && ws.kind === 'machine') {
    const split = splitLastSegment(ws.root);
    if (!split) throw new CodeRouteError(409, 'not-on-this-machine', "This app's folder on the other machine is a whole drive, so it can't be cloned as a folder here.");
    const otherNode = ws.nodeId;
    const existing = locationAt(container, otherNode, split.parent);
    const known = existing === null ? undefined : container.store.locations.pathsForNode(self).find((p) => p.locationId === existing);
    const parent = known?.path ?? (await existingFolder(body.parentPath, 'parentPath'));
    const target = containedTarget(parent, join(parent, split.name));
    return {
      target,
      after: () => {
        const locationId = existing ?? container.store.locations.create({ id: randomUUID(), name: freeLocationName(container, splitLastSegment(parent)?.name ?? split.name) }).id;
        if (!known) container.store.locations.setPath({ locationId, nodeId: self, path: parent });
        // The other machine's own folder, read from the app it made: without it the app would stop resolving there.
        if (existing === null) container.store.locations.setPath({ locationId, nodeId: otherNode, path: split.parent });
        const updated = container.store.apps.update(app.id, { workspace: { kind: 'location', locationId, subpath: split.name }, updatedAt: Date.now() });
        moveAppChats(container, app, updated);
        return updated;
      },
    };
  }
  throw new CodeRouteError(409, 'not-on-this-machine', "This app's folder isn't on this machine.");
}

export function appRepoRoutes(container: Container): Hono {
  const app = new Hono();
  const appOf = (id: string): App => getAppOrThrow(container, id);
  const rootOf = (id: string): string => appRootOrThrow(container, appOf(id));

  // --- The repo on this machine (Stage 1) ------------------------------------------------------------------------

  app.get('/:id/repo', async (c) => {
    return c.json(await codeCall(() => repoState(container, appOf(c.req.param('id')))));
  });

  /**
   * Stores this folder's remotes on the app ("Use this folder's remotes"). With `onlyIfNone`, only for an app that
   * has none stored: what the Git tab posts the first time it opens for an app made before the tab existed.
   */
  app.post('/:id/repo/record', async (c) => {
    const current = appOf(c.req.param('id'));
    const body = (await readJsonBody(c)) as { onlyIfNone?: unknown };
    if (body.onlyIfNone === true && usableRemotes(current, remoteOpts(container)).length > 0) {
      return c.json({ app: appView(container, current), repo: await codeCall(() => repoState(container, current)), skipped: [] });
    }
    const recorded = await codeCall(() => recordRemotes(container, current));
    if (recorded === null) throw new CodeRouteError(409, 'not-a-repo', "This app's folder isn't a git repository on this machine, so there are no remotes to read.");
    return c.json({ app: appView(container, recorded.app), repo: await codeCall(() => repoState(container, recorded.app)), skipped: recorded.skipped });
  });

  /**
   * "Fix this folder": adds the stored remotes this folder lacks, and changes the address of the ones named in
   * `change`. Stored remotes can come from a paired machine by sync, so an address the folder already has is only
   * replaced for a remote the card showed with both addresses, and the app's stored address must still be the one
   * it showed (`to`), or nothing is changed. Never removes a remote.
   */
  app.post('/:id/repo/apply', async (c) => {
    const current = appOf(c.req.param('id'));
    const root = appRootOrThrow(container, current);
    const remotes = usableRemotes(current, remoteOpts(container));
    const body = (await readJsonBody(c)) as { change?: unknown };
    const change = body.change === undefined ? [] : body.change;
    if (!Array.isArray(change) || !change.every((x): x is { name: string; to: string } => !!x && typeof x === 'object' && typeof (x as { name?: unknown }).name === 'string' && typeof (x as { to?: unknown }).to === 'string')) {
      throw new HTTPException(400, { message: '"change" must be a list of { name, to }.' });
    }
    for (const x of change) {
      if (remotes.find((r) => r.name === x.name)?.url !== x.to) {
        throw new CodeRouteError(409, 'git-failed', `The stored address of "${x.name}" has changed since it was shown. Look again before fixing this folder.`);
      }
    }
    const mayChange = new Set(change.map((x) => x.name));
    const result = await codeCall(() => git.applyRemotes(root, remotes, { ...remoteOpts(container), mayChange }));
    return c.json({ ...result, repo: await codeCall(() => repoState(container, current)) });
  });

  /** Makes a folder that has files but no repo into one, with the stored remotes ("Make this a repo"). Commits nothing. */
  app.post('/:id/repo/init', async (c) => {
    const current = appOf(c.req.param('id'));
    const root = appRootOrThrow(container, current);
    await codeCall(() => git.init(root, usableRemotes(current, remoteOpts(container)), remoteOpts(container)));
    return c.json({ repo: await codeCall(() => repoState(container, current)) });
  });

  /**
   * Clones the app's repo onto this machine ("Clone here") from its clone remote, then adds the others. The folder
   * it lands in must be missing or empty. Uses this machine's own git sign-in; no credential is stored or sent.
   */
  app.post('/:id/repo/clone', async (c) => {
    const id = c.req.param('id');
    const current = appOf(id);
    const body = (await readJsonBody(c)) as CloneBody;
    const opts = remoteOpts(container);
    const remotes = usableRemotes(current, opts);
    const from = pickCloneRemote(remotes, current.cloneRemote);
    if (!from) throw new CodeRouteError(409, 'no-remotes', 'This app has no git remote stored, so there is nothing to clone. Open it on the machine that has its folder first.');
    if (isCloning(id)) throw new CodeRouteError(409, 'git-failed', 'A clone of this app is already running on this machine.');
    // Marked as cloning before the first await, so a second click (the app home's card and the Git tab's) can't start another.
    const { result, after } = await whileCloning(id, async (job) => {
      const where = await cloneTarget(container, current, body);
      if (!job.claimFolder(where.target)) throw new CodeRouteError(409, 'git-failed', 'Another clone is already running into that folder.');
      const others = remotes.filter((r) => r.name !== from.name);
      return { result: await codeCall(() => git.clone(where.target, from, others, { ...opts, signal: job.signal, onProgress: job.report })), after: where.after };
    });
    const updated = after();
    // Its chats' folders resolve now: tell every window, as setting a location's path does.
    for (const chat of container.store.chats.list()) if (chat.appId === id) container.events?.emit({ type: 'chat-updated', chat });
    return c.json({ output: result.output, app: appView(container, updated), repo: await codeCall(() => repoState(container, updated)) });
  });

  /** Stops this app's running clone ("Cancel"). The clone's own request then fails with "Cancelled." and removes what it made. */
  app.post('/:id/repo/clone-cancel', (c) => {
    const id = c.req.param('id');
    appOf(id);
    if (!cancelClone(id)) throw new CodeRouteError(409, 'git-failed', 'No clone of this app is running on this machine.');
    return c.body(null, 204);
  });

  // --- The Git tab's local reads (Stage 2) -----------------------------------------------------------------------

  app.get('/:id/git/log', async (c) => {
    const root = rootOf(c.req.param('id'));
    const num = (raw: string | undefined, fallback: number): number => (raw !== undefined && /^\d{1,7}$/.test(raw) ? Number(raw) : fallback);
    return c.json(await codeCall(() => git.log(root, { skip: num(c.req.query('skip'), 0), limit: num(c.req.query('limit'), 50) })));
  });

  app.get('/:id/git/commits/:sha', async (c) => {
    const root = rootOf(c.req.param('id'));
    return c.json(await codeCall(() => git.show(root, c.req.param('sha'))));
  });

  app.get('/:id/git/stats', async (c) => {
    const root = rootOf(c.req.param('id'));
    return c.json(await codeCall(() => git.stats(root)));
  });

  app.get('/:id/git/remotes', async (c) => {
    const root = rootOf(c.req.param('id'));
    return c.json(await codeCall(() => git.remotesView(root)));
  });

  // Branches: every local branch against the default one, and deleting one the safe way.
  app.get('/:id/git/branch-list', async (c) => {
    const root = rootOf(c.req.param('id'));
    return c.json(await codeCall(() => git.branchList(root)));
  });

  app.post('/:id/git/branch-delete', async (c) => {
    const root = rootOf(c.req.param('id'));
    const branch = ((await readJsonBody(c)) as { branch?: unknown }).branch;
    if (typeof branch !== 'string' || branch.includes('\0')) throw new CodeRouteError(400, 'bad-branch', '"branch" is required and must be a string.');
    await codeCall(() => git.deleteBranch(root, branch));
    return c.body(null, 204);
  });

  app.post('/:id/git/fetch', async (c) => {
    const root = rootOf(c.req.param('id'));
    return c.json(await codeCall(() => git.fetch(root)));
  });

  // --- GitHub (Stages 2 and 3) -----------------------------------------------------------------------------------
  // From GitHub, not the folder, so these work wherever the app's folder is.

  /** The numbers only GitHub has; `commitsSinceRelease` is counted in the folder when it is here and has the tag. */
  app.get('/:id/github-stats', async (c) => {
    const current = appOf(c.req.param('id'));
    const repo = githubRepoOrThrow(current);
    const status = workspaceResolver(container)(current.workspace);
    let branch: string | null = null;
    if (status.status === 'ok') branch = await git.status(status.root).then((s) => s.branch, () => null);
    const stats = await codeCall(() => githubOf(container).repoStats(repo, branch));
    let commitsSinceRelease: number | null = null;
    if (status.status === 'ok' && stats.latestRelease) {
      const tag = stats.latestRelease.tag;
      commitsSinceRelease = await git.commitsSinceTag(status.root, tag).catch(() => null);
    }
    return c.json({ ...stats, commitsSinceRelease });
  });

  app.post('/:id/issues', async (c) => {
    const repo = githubRepoOrThrow(appOf(c.req.param('id')));
    const body = (await readJsonBody(c)) as { title?: unknown; body?: unknown };
    const title = requireText(body.title, 'title', 256);
    const text = requireText(body.body ?? '', 'body', 60_000, true);
    return c.json(await codeCall(() => githubOf(container).issueCreate(repo, title, text)), 201);
  });

  app.get('/:id/prs', async (c) => {
    const repo = githubRepoOrThrow(appOf(c.req.param('id')));
    const state = stateOf(c.req.query('state'));
    return c.json({ repo, pulls: await codeCall(() => githubOf(container).prs(repo, state)) });
  });

  app.post('/:id/prs', async (c) => {
    const repo = githubRepoOrThrow(appOf(c.req.param('id')));
    const body = (await readJsonBody(c)) as { title?: unknown; body?: unknown; head?: unknown; base?: unknown; draft?: unknown };
    const title = requireText(body.title, 'title', 256);
    const text = requireText(body.body ?? '', 'body', 60_000, true);
    const head = requireText(body.head, 'head', 255);
    const base = requireText(body.base, 'base', 255);
    if (body.draft !== undefined && typeof body.draft !== 'boolean') throw new HTTPException(400, { message: '"draft" must be true or false.' });
    return c.json(await codeCall(() => githubOf(container).prCreate(repo, { title, body: text, head, base, draft: body.draft === true })), 201);
  });

  app.get('/:id/prs/:n', async (c) => {
    const repo = githubRepoOrThrow(appOf(c.req.param('id')));
    const n = numberOf(c.req.param('n'), 'a pull request');
    return c.json(await codeCall(() => githubOf(container).prView(repo, n)));
  });

  app.post('/:id/prs/:n/comment', async (c) => {
    const repo = githubRepoOrThrow(appOf(c.req.param('id')));
    const n = numberOf(c.req.param('n'), 'a pull request');
    const text = requireText(((await readJsonBody(c)) as { body?: unknown }).body, 'body', 60_000);
    await codeCall(() => githubOf(container).prComment(repo, n, text));
    return c.body(null, 204);
  });

  for (const action of ['close', 'reopen'] as const) {
    app.post(`/:id/prs/:n/${action}`, async (c) => {
      const repo = githubRepoOrThrow(appOf(c.req.param('id')));
      const n = numberOf(c.req.param('n'), 'a pull request');
      await codeCall(() => (action === 'close' ? githubOf(container).prClose(repo, n) : githubOf(container).prReopen(repo, n)));
      return c.body(null, 204);
    });
  }

  app.post('/:id/prs/:n/merge', async (c) => {
    const repo = githubRepoOrThrow(appOf(c.req.param('id')));
    const n = numberOf(c.req.param('n'), 'a pull request');
    const method = ((await readJsonBody(c)) as { method?: unknown }).method;
    if (method !== 'merge' && method !== 'squash' && method !== 'rebase') throw new HTTPException(400, { message: '"method" must be "merge", "squash" or "rebase".' });
    await codeCall(() => githubOf(container).prMerge(repo, n, method));
    return c.body(null, 204);
  });

  // Checks: the repo's GitHub Actions runs. `branch` narrows to one branch; left out, every branch.
  app.get('/:id/runs', async (c) => {
    const repo = githubRepoOrThrow(appOf(c.req.param('id')));
    const raw = c.req.query('branch');
    const branch = raw === undefined || raw === '' ? null : raw;
    return c.json({ repo, runs: await codeCall(() => githubOf(container).runs(repo, branch)) });
  });

  app.get('/:id/runs/:run', async (c) => {
    const repo = githubRepoOrThrow(appOf(c.req.param('id')));
    const run = numberOf(c.req.param('run'), 'a run');
    return c.json(await codeCall(() => githubOf(container).run(repo, run)));
  });

  app.post('/:id/runs/:run/rerun', async (c) => {
    const repo = githubRepoOrThrow(appOf(c.req.param('id')));
    const run = numberOf(c.req.param('run'), 'a run');
    const failed = ((await readJsonBody(c)) as { failed?: unknown }).failed;
    if (failed !== undefined && typeof failed !== 'boolean') throw new HTTPException(400, { message: '"failed" must be true or false.' });
    await codeCall(() => githubOf(container).runRerun(repo, run, failed === true));
    return c.body(null, 204);
  });

  // Releases: read-only here. Publishing one is never done from this tab.
  app.get('/:id/releases', async (c) => {
    const repo = githubRepoOrThrow(appOf(c.req.param('id')));
    return c.json({ repo, releases: await codeCall(() => githubOf(container).releases(repo)) });
  });

  /** One release by `?tag=` (a tag can hold a `/`, so it isn't a path segment), with the commits since it where the folder is here and has the tag. */
  app.get('/:id/release', async (c) => {
    const current = appOf(c.req.param('id'));
    const repo = githubRepoOrThrow(current);
    const tag = c.req.query('tag');
    if (tag === undefined || tag === '') throw new HTTPException(400, { message: '"tag" is required.' });
    const release = await codeCall(() => githubOf(container).release(repo, tag));
    const status = workspaceResolver(container)(current.workspace);
    const commitsSince = status.status === 'ok' ? await git.commitsSinceTag(status.root, release.tag).catch(() => null) : null;
    return c.json({ ...release, commitsSince });
  });

  app.get('/:id/discussions', async (c) => {
    const repo = githubRepoOrThrow(appOf(c.req.param('id')));
    return c.json({ repo, ...(await codeCall(() => githubOf(container).discussions(repo))) });
  });

  app.get('/:id/discussions/:n', async (c) => {
    const repo = githubRepoOrThrow(appOf(c.req.param('id')));
    const n = numberOf(c.req.param('n'), 'a discussion');
    return c.json(await codeCall(() => githubOf(container).discussion(repo, n)));
  });

  app.post('/:id/discussions/:n/reply', async (c) => {
    const repo = githubRepoOrThrow(appOf(c.req.param('id')));
    const n = numberOf(c.req.param('n'), 'a discussion');
    const text = requireText(((await readJsonBody(c)) as { body?: unknown }).body, 'body', 60_000);
    await codeCall(() => githubOf(container).discussionReply(repo, n, text));
    return c.body(null, 204);
  });

  return app;
}
