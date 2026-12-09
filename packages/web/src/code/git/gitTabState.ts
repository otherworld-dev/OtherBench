import { create } from 'zustand';

/**
 * Where each Git tab is (spec 2026-12-08-git-tab-design): the view showing and
 * what is open in it, per owner (a chat or an app home), as the Issues view
 * is kept per owner. In memory only; a reload starts on Changes.
 */
export type GitView = 'changes' | 'commits' | 'branches' | 'issues' | 'pulls' | 'checks' | 'releases' | 'discussions';

export interface GitTabView {
  view: GitView;
  commit: string | null;
  pull: number | null;
  /** The issue open in the Issues view of an app on a Gitea server (GitHub's is kept with the Issues tab's own state). */
  issue: number | null;
  discussion: number | null;
  /** The workflow run open in Checks, and the release open in Releases (by tag). */
  run: number | null;
  release: string | null;
}

const START: GitTabView = { view: 'changes', commit: null, pull: null, issue: null, discussion: null, run: null, release: null };

interface GitTabState {
  views: Record<string, GitTabView>;
  setView(owner: string, patch: Partial<GitTabView>): void;
  /**
   * Something asked for the Issues tab (the Overview opening an app's issues) while the Git tab stands in for it:
   * the next Git tab shown opens on its Issues view, then clears this. A tab that is merely the saved or default one
   * never sets it, so the Git tab otherwise opens where it was left.
   */
  issuesRequested: boolean;
  requestIssues(): void;
  clearIssuesRequest(): void;
}

export const useGitTab = create<GitTabState>((set) => ({
  views: {},
  setView: (owner, patch) => set((s) => ({ views: { ...s.views, [owner]: { ...(s.views[owner] ?? START), ...patch } } })),
  issuesRequested: false,
  requestIssues: () => set({ issuesRequested: true }),
  clearIssuesRequest: () => set({ issuesRequested: false }),
}));

export function gitViewOf(views: Record<string, GitTabView>, owner: string): GitTabView {
  return views[owner] ?? START;
}

/**
 * The remote Push goes to without asking, per app, on this device only: the
 * "Don't ask again for this app" tick. Not synced, so each machine can have
 * its own answer.
 */
const PUSH_REMOTE_KEY = 'otherbench.pushRemote';

function readPushRemotes(): Record<string, string> {
  try {
    const raw = JSON.parse(localStorage.getItem(PUSH_REMOTE_KEY) ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return {};
  }
}

export function savedPushRemote(appId: string): string | null {
  return readPushRemotes()[appId] ?? null;
}

/** `null` clears it, so Push asks again. */
export function savePushRemote(appId: string, remote: string | null): void {
  const all = readPushRemotes();
  if (remote === null) delete all[appId];
  else all[appId] = remote;
  try {
    localStorage.setItem(PUSH_REMOTE_KEY, JSON.stringify(all));
  } catch {
    // Storage full or blocked: Push just asks next time.
  }
}
