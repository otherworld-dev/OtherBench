import { githubRepoFromRemotes } from '@otherbench/core/domain/apps.js';
import { diffRemotes, pickCloneRemote, storableRemotes, usableRemotes } from '@otherbench/core/domain/app-remotes.js';
import type { App } from '@otherbench/core/ports/store.js';
import type { AppRemote, AppRepoState, RepoFolderState } from '@otherbench/core/types/code.js';
import type { Container } from '../container.js';
import { workspaceResolver } from '../workspace-view.js';
import { git } from './git.js';

/**
 * An app's repo on this machine (spec 2026-12-08-git-tab-design, Stage 1):
 * what its folder is here next to the remotes the app stores, and recording a
 * folder's remotes on the app. Reads and one store write; nothing here clones
 * or changes a folder (routes/app-repo.ts does, on a click).
 */

/** A clone running on this machine: git's latest progress line, and the way to stop it. */
interface CloneJob {
  progress: string | null;
  controller: AbortController;
}

/** Apps with a clone running on this machine (one at a time each), and the folders being cloned into. */
const cloning = new Map<string, CloneJob>();
const cloningInto = new Set<string>();

export function isCloning(appId: string): boolean {
  return cloning.has(appId);
}

/** git's latest progress line for the app's running clone; null with none running or nothing said yet. */
export function cloneProgress(appId: string): string | null {
  return cloning.get(appId)?.progress ?? null;
}

/** Stops the app's running clone; false when there is none. What it made is removed by the clone itself. */
export function cancelClone(appId: string): boolean {
  const job = cloning.get(appId);
  if (!job) return false;
  job.controller.abort();
  return true;
}

const folderKey = (path: string): string => path.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();

/** What a running clone is handed: where to claim its folder, how to stop, and where to say how far it has got. */
export interface CloneRun {
  /** False means another clone already has that folder. */
  claimFolder: (target: string) => boolean;
  signal: AbortSignal;
  report: (line: string) => void;
}

/**
 * Runs `fn` as the app's one clone. The app is marked before anything is awaited, so two requests can't both start;
 * `claimFolder` then marks where it lands, so two apps sharing a folder can't clone into it at once either (the
 * loser's clean-up would otherwise remove the winner's clone).
 */
export async function whileCloning<T>(appId: string, fn: (run: CloneRun) => Promise<T>): Promise<T> {
  const job: CloneJob = { progress: null, controller: new AbortController() };
  cloning.set(appId, job);
  let claimed: string | null = null;
  try {
    return await fn({
      claimFolder: (target) => {
        const key = folderKey(target);
        if (cloningInto.has(key)) return false;
        cloningInto.add(key);
        claimed = key;
        return true;
      },
      signal: job.controller.signal,
      report: (line) => {
        job.progress = line;
      },
    });
  } finally {
    cloning.delete(appId);
    if (claimed !== null) cloningInto.delete(claimed);
  }
}

/** Local paths as remotes: only a container made by a test says so. */
export function remoteOpts(container: Container): { allowLocal: boolean } {
  return { allowLocal: container.allowLocalRemotes === true };
}

/** The last name in a path written with either separator, and what is before it; null for a drive or a root. */
export function splitLastSegment(path: string): { parent: string; name: string } | null {
  const trimmed = path.replace(/[\\/]+$/, '');
  const at = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (at < 0) return null;
  const name = trimmed.slice(at + 1);
  let parent = trimmed.slice(0, at);
  if (name === '' || /^[A-Za-z]:$/.test(name)) return null;
  // `E:` alone means the drive's current folder; its root is `E:\`.
  if (/^[A-Za-z]:$/.test(parent)) parent += '\\';
  if (parent === '') parent = '/';
  return { parent, name };
}

async function folderState(container: Container, app: App, stored: AppRemote[]): Promise<RepoFolderState> {
  const status = workspaceResolver(container)(app.workspace);
  if (status.status === 'none' || app.workspace === null) return { state: 'none' };
  if (status.status === 'unresolved' && status.reason === 'no-location-path' && app.workspace.kind === 'location') {
    const location = container.store.locations.get(app.workspace.locationId);
    // A location that is gone here leaves nothing to ask about.
    if (!location) return { state: 'none' };
    return { state: 'needs-location', locationId: location.id, locationName: location.name, subpath: app.workspace.subpath };
  }
  if (status.status === 'unresolved' && status.reason === 'other-machine' && app.workspace.kind === 'machine') {
    const split = splitLastSegment(app.workspace.root);
    if (!split) return { state: 'none' };
    const machine = container.store.peers.get(app.workspace.nodeId)?.name ?? 'another machine';
    return { state: 'other-machine', machine, path: app.workspace.root, folderName: split.name };
  }
  const root = status.status === 'ok' ? status.root : (status.hint?.path ?? null);
  if (root === null) return { state: 'none' };
  // The resolver's own check says "missing"; the disk is asked again, since a folder can appear or go in between.
  const kind = await git.folderState(root);
  if (kind === 'missing' || kind === 'empty') return { state: 'empty', root };
  if (kind === 'not-repo') return { state: 'not-repo', root };
  const raw = await git.remotesRaw(root);
  const here = storableRemotes(raw, remoteOpts(container)).remotes;
  // A folder remote OtherBench wouldn't store (http://, a local path) is there, just not listed: it isn't "missing",
  // and "Fix this folder" leaves it alone, so it is not reported as something to fix.
  const present = new Set(raw.map((r) => r.name));
  const differs = diffRemotes(stored, here).filter((d) => !(d.kind === 'missing-here' && present.has(d.name)));
  return { state: 'repo', root, remotes: here, differs };
}

export async function repoState(container: Container, app: App): Promise<AppRepoState> {
  const remotes = usableRemotes(app, remoteOpts(container));
  return {
    remotes,
    cloneRemote: pickCloneRemote(remotes, app.cloneRemote)?.name ?? null,
    folder: await folderState(container, app, remotes),
    cloning: isCloning(app.id),
    cloneProgress: cloneProgress(app.id),
  };
}

/**
 * Stores the folder's remotes on the app, replacing what it had, and fills in
 * the GitHub repo when the app has none and a remote is on GitHub. Credentials
 * are taken out and anything that may not be stored is left out and named in
 * `skipped`. The clone remote is kept while it is still one of them. Null
 * when the folder isn't a repo here.
 */
export async function recordRemotes(container: Container, app: App): Promise<{ app: App; skipped: string[] } | null> {
  const status = workspaceResolver(container)(app.workspace);
  if (status.status !== 'ok' || (await git.folderState(status.root)) !== 'repo') return null;
  const { remotes, skipped } = storableRemotes(await git.remotesRaw(status.root), remoteOpts(container));
  const cloneRemote = remotes.some((r) => r.name === app.cloneRemote) ? (app.cloneRemote ?? null) : null;
  const githubRepo = app.githubRepo ?? githubRepoFromRemotes(remotes);
  const updated = container.store.apps.update(app.id, { remotes, cloneRemote, githubRepo, updatedAt: Date.now() });
  return { app: updated, skipped };
}

/**
 * Records the folder's remotes for an app that has none stored: what makes
 * "add the repo in the app's settings" configure it by itself. A folder that
 * isn't a repo, or git failing, is left for the Git tab to say.
 */
export async function recordRemotesIfNone(container: Container, app: App): Promise<App> {
  if (usableRemotes(app, remoteOpts(container)).length > 0) return app;
  try {
    return (await recordRemotes(container, app))?.app ?? app;
  } catch (err) {
    console.error(`[otherbench-server] could not read the remotes of app "${app.name}":`, err instanceof Error ? err.message : err);
    return app;
  }
}
