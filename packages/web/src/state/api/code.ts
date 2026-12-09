/** Code mode calls and shapes: `api.appFolders`, `api.apps`, `api.terminals` and `api.appNotes`. */
import type { App, AppFolder, AppNotesVersion } from '@otherbench/core/ports/store.js';
import type {
  AppGiteaInfo,
  AppRemote,
  AppRepoState,
  DiscussionDetail,
  DiscussionSummary,
  FeatureOffCode,
  GhErrorCode,
  GiteaErrorCode,
  GitBranchList,
  GitCommit,
  GitErrorCode,
  GitLocalStats,
  GitRemotesView,
  GithubRepoStats,
  GitStatus,
  IssueDetail,
  IssueSummary,
  MergeMethod,
  PullDetail,
  PullRequestDetail,
  PullSummary,
  ReleaseDetail,
  ReleaseSummary,
  WorkflowRun,
  WorkflowRunDetail,
} from '@otherbench/core/types/code.js';
import type { AppNotesVersionSummary, AppNotesView, FactSaved, PlacedFact } from '@otherbench/core/domain/app-notes.js';
import type { Bookmark, DeckBoardView, DeckCardDetail, NextcloudErrorCode, WikiPage, WikiTree } from '@otherbench/core/types/nextcloud.js';
import type { TerminalInfo, TerminalStatus } from '@otherbench/core/types/terminal.js';
import type { ViewEntry, ViewText } from './view.js';
import { streamApiUrl } from '../transport.js';
import { request, post, put, patch, del } from './http.js';

/**
 * The `code` a Code tab route's failure names (spec 2026-10-20-code-tab-design,
 * "Error states the panels must handle"; server `code/route-errors.ts`). The
 * panels pick their one-line copy by it.
 */
export type CodeErrorCode = GitErrorCode | GhErrorCode | GiteaErrorCode | 'not-on-this-machine' | 'no-github-repo' | 'no-remotes' | NextcloudErrorCode | FeatureOffCode;

/** `POST /api/apps` (spec 2026-10-20-code-tab-design, "The New app form"). The folder is required. */
export interface CreateAppBody {
  /** Trimmed, 1 to 80 characters. */
  name: string;
  /** An absolute path on this machine. */
  workspacePath: string;
  /** "owner/name"; null or blank for none. */
  githubRepo?: string | null;
  linkedProjectId?: string | null;
  /** Not an archived profile. */
  defaultProfileId?: string | null;
  /** Left out: the new app goes to the bottom. */
  sortOrder?: number;
  /** The app folder it sits in; null for the top level. */
  folderId?: string | null;
  /** A Nextcloud Deck board id; null for none. */
  deckBoardId?: number | null;
  /** The Collectives collective and page path holding the app's wiki; null for none. */
  wikiCollective?: string | null;
  wikiPagePath?: string | null;
  /** The Nextcloud bookmark tag for the app's links; null for none. */
  bookmarkTag?: string | null;
  /**
   * The repo's git remotes, typed in the app form: each `https://host/path`, `ssh://host/path` or `user@host:path`,
   * with no password in it. Left out on create, they are read from the folder when it is a repo.
   */
  remotes?: AppRemote[];
}

/** `PATCH /api/apps/:id`: any of these. The folder can't be cleared; a new one moves every chat in the app with it. */
export type PatchAppBody = Partial<CreateAppBody> & { open?: boolean; /** One of the app's stored remotes, by name; null for origin, else the first. */ cloneRemote?: string | null };

/** `GET /api/apps/:id/github-stats`: GitHub's numbers, and the commits since its latest release where this machine's folder has that tag. */
export type GithubStatsView = GithubRepoStats & { commitsSinceRelease: number | null };

/** What a clone needs when the app's folder doesn't resolve here: this machine's folder for its location, or a folder to clone under. */
export interface CloneAppBody {
  locationPath?: string;
  parentPath?: string;
}

/** `GET /api/apps/detect-repo`: `isRepo` only for a repo's top level; its GitHub `origin`, when it has one. */
export interface DetectRepoResult {
  githubRepo: string | null;
  isRepo: boolean;
  /** The folder's own remotes, any credential taken out; empty for a folder that isn't a repo. */
  remotes?: AppRemote[];
}

export interface GitBranch {
  name: string;
  current: boolean;
}

/** Folders for apps in the Code sidebar (plan 2026-10-25-app-folders; server `routes/app-folders.ts`). */
export const appFoldersApi = {
  /** In sidebar order. */
  list: () => request<AppFolder[]>('/app-folders'),
  create: (body: { name?: string; sortOrder?: number } = {}) => post<AppFolder>('/app-folders', body),
  patch: (id: string, body: { name?: string; sortOrder?: number }) => patch<AppFolder>(`/app-folders/${encodeURIComponent(id)}`, body),
  /** Its apps move to the top level; none are deleted. */
  delete: (id: string) => del(`/app-folders/${encodeURIComponent(id)}`),
};

/**
 * Apps and their git, GitHub issues and files (spec 2026-10-20-code-tab-design; server `routes/apps.ts`).
 * Each failure's `code` (a `CodeErrorCode`) and, for git-failed/gh-failed, `stderr` are on the ApiError.
 * The git and files routes answer 409 `not-on-this-machine` when the app's folder isn't here; the issue routes
 * work wherever the folder is, and answer 409 `no-github-repo` for an app with none.
 */
export const appsApi = {
  /** In sidebar order. */
  list: () => request<App[]>('/apps'),
  get: (id: string) => request<App>(`/apps/${encodeURIComponent(id)}`),
  create: (body: CreateAppBody) => post<App>('/apps', body),
  patch: (id: string, body: PatchAppBody) => patch<App>(`/apps/${encodeURIComponent(id)}`, body),
  /** Its chats go back to Chat mode (`appId: null`); none are deleted. */
  delete: (id: string) => del(`/apps/${encodeURIComponent(id)}`),
  /** What the New app form pre-fills from a folder: an absolute path on this machine. */
  detectRepo: (path: string) => request<DetectRepoResult>(`/apps/detect-repo?path=${encodeURIComponent(path)}`),
  git: {
    status: (id: string) => request<GitStatus>(`/apps/${encodeURIComponent(id)}/git/status`),
    /** One file's diff, or the whole tree's without `path`. */
    diff: (id: string, path?: string) =>
      request<{ diff: string }>(`/apps/${encodeURIComponent(id)}/git/diff${path !== undefined ? `?path=${encodeURIComponent(path)}` : ''}`),
    /** `paths` defaults to 'all' (every change); a list commits only those. */
    commit: (id: string, body: { message: string; paths?: string[] | 'all' }) => post<{ sha: string }>(`/apps/${encodeURIComponent(id)}/git/commit`, body),
    pull: (id: string) => post<{ output: string }>(`/apps/${encodeURIComponent(id)}/git/pull`),
    /** `setUpstream` for a branch with no upstream yet ("Push and set upstream"). */
    push: (id: string, opts: { setUpstream?: boolean; remote?: string } = {}) => post<{ output: string }>(`/apps/${encodeURIComponent(id)}/git/push`, opts),
    /** Every remote; nothing is merged. (Git tab) */
    fetch: (id: string) => post<{ output: string }>(`/apps/${encodeURIComponent(id)}/git/fetch`),
    /** The current branch's log, newest first. (Git tab) */
    log: (id: string, opts: { skip?: number; limit?: number } = {}) =>
      request<{ commits: GitCommit[]; more: boolean }>(`/apps/${encodeURIComponent(id)}/git/log?skip=${opts.skip ?? 0}&limit=${opts.limit ?? 50}`),
    /** One commit with its diff. (Git tab) */
    show: (id: string, sha: string) => request<{ commit: GitCommit; diff: string }>(`/apps/${encodeURIComponent(id)}/git/commits/${encodeURIComponent(sha)}`),
    /** Every local branch against the default one. (Git tab) */
    branchList: (id: string) => request<GitBranchList>(`/apps/${encodeURIComponent(id)}/git/branch-list`),
    /** Deletes a local branch the safe way: git refuses one that isn't merged (204 otherwise). */
    branchDelete: (id: string, branch: string) => post<void>(`/apps/${encodeURIComponent(id)}/git/branch-delete`, { branch }),
    stats: (id: string) => request<GitLocalStats>(`/apps/${encodeURIComponent(id)}/git/stats`),
    /** Where the current branch stands against each remote, as of the last fetch. (Git tab) */
    remotes: (id: string) => request<GitRemotesView>(`/apps/${encodeURIComponent(id)}/git/remotes`),
    branches: (id: string) => request<{ branches: GitBranch[] }>(`/apps/${encodeURIComponent(id)}/git/branches`),
    /** Switches to an existing branch (204); refetch the status after. */
    checkout: (id: string, branch: string) => post<void>(`/apps/${encodeURIComponent(id)}/git/checkout`, { branch }),
    /** Creates the branch and switches to it (204); refetch the status after. */
    branch: (id: string, branch: string) => post<void>(`/apps/${encodeURIComponent(id)}/git/branch`, { branch }),
  },
  /**
   * The app's repo on this machine against its stored remotes (spec 2026-12-08-git-tab-design).
   */
  repo: {
    get: (id: string) => request<AppRepoState>(`/apps/${encodeURIComponent(id)}/repo`),
    /** Stores this folder's remotes on the app; `onlyIfNone` leaves an app that already has some alone. */
    record: (id: string, opts: { onlyIfNone?: boolean } = {}) => post<{ app: App; repo: AppRepoState; skipped: string[] }>(`/apps/${encodeURIComponent(id)}/repo/record`, opts),
    /**
     * Adds the stored remotes the folder lacks, and changes the address of those in `change`, each with the new
     * address the user was shown (the server refuses if the stored one is no longer that). Never removes one.
     */
    apply: (id: string, change: { name: string; to: string }[] = []) =>
      post<{ added: string[]; changed: string[]; repo: AppRepoState }>(`/apps/${encodeURIComponent(id)}/repo/apply`, { change }),
    /** Makes a folder with files a repo, with the stored remotes. */
    init: (id: string) => post<{ repo: AppRepoState }>(`/apps/${encodeURIComponent(id)}/repo/init`, {}),
    /** Stops the clone running for this app on this machine; 409 when there is none. */
    cloneCancel: (id: string) => post<void>(`/apps/${encodeURIComponent(id)}/repo/clone-cancel`, {}),
    /** Clones the repo onto this machine and adds every remote. Can take minutes. */
    clone: (id: string, body: CloneAppBody = {}) => post<{ output: string; app: App; repo: AppRepoState }>(`/apps/${encodeURIComponent(id)}/repo/clone`, body),
  },
  githubStats: (id: string) => request<GithubStatsView>(`/apps/${encodeURIComponent(id)}/github-stats`),
  /** Pull requests in the Git tab (`pulls.get` below is the older, smaller one a chat is started from). */
  prs: {
    list: (id: string, state?: 'open' | 'closed') => request<{ repo: string; pulls: PullSummary[] }>(`/apps/${encodeURIComponent(id)}/prs${state !== undefined ? `?state=${state}` : ''}`),
    get: (id: string, n: number) => request<PullDetail>(`/apps/${encodeURIComponent(id)}/prs/${n}`),
    create: (id: string, body: { title: string; body?: string; head: string; base: string; draft?: boolean }) => post<{ number: number; url: string }>(`/apps/${encodeURIComponent(id)}/prs`, body),
    comment: (id: string, n: number, body: string) => post<void>(`/apps/${encodeURIComponent(id)}/prs/${n}/comment`, { body }),
    close: (id: string, n: number) => post<void>(`/apps/${encodeURIComponent(id)}/prs/${n}/close`),
    reopen: (id: string, n: number) => post<void>(`/apps/${encodeURIComponent(id)}/prs/${n}/reopen`),
    merge: (id: string, n: number, method: MergeMethod) => post<void>(`/apps/${encodeURIComponent(id)}/prs/${n}/merge`, { method }),
  },
  /** Checks: the repo's GitHub Actions runs, for one branch or all of them. */
  runs: {
    list: (id: string, branch?: string) => request<{ repo: string; runs: WorkflowRun[] }>(`/apps/${encodeURIComponent(id)}/runs${branch ? `?branch=${encodeURIComponent(branch)}` : ''}`),
    get: (id: string, run: number) => request<WorkflowRunDetail>(`/apps/${encodeURIComponent(id)}/runs/${run}`),
    /** Every job again, or with `failed` only the ones that failed. */
    rerun: (id: string, run: number, failed = false) => post<void>(`/apps/${encodeURIComponent(id)}/runs/${run}/rerun`, { failed }),
  },
  /** The repo's releases, read-only. */
  releases: {
    list: (id: string) => request<{ repo: string; releases: ReleaseSummary[] }>(`/apps/${encodeURIComponent(id)}/releases`),
    get: (id: string, tag: string) => request<ReleaseDetail>(`/apps/${encodeURIComponent(id)}/release?tag=${encodeURIComponent(tag)}`),
  },
  /**
   * The app's repo on a Gitea (or Forgejo) server: its issues and pull requests, read with an access token saved for
   * that host on this machine. The token can be saved and removed, and is never sent back.
   */
  gitea: {
    /** Where the repo is and whether this machine has a token for it; null when the app isn't on a Gitea server. */
    info: (id: string) => request<AppGiteaInfo | null>(`/apps/${encodeURIComponent(id)}/gitea`),
    /**
     * Saved only once the server has confirmed whose token it is. `host` is the host the user was shown: the server
     * refuses, sending the token nowhere, if the app's repo is no longer on it.
     */
    saveToken: (id: string, host: string, token: string) => put<AppGiteaInfo>(`/apps/${encodeURIComponent(id)}/gitea/token`, { host, token }),
    removeToken: (id: string) => del(`/apps/${encodeURIComponent(id)}/gitea/token`),
    issues: (id: string, state?: 'open' | 'closed') => request<{ repo: string; issues: IssueSummary[] }>(`/apps/${encodeURIComponent(id)}/gitea/issues${state !== undefined ? `?state=${state}` : ''}`),
    issue: (id: string, n: number) => request<IssueDetail>(`/apps/${encodeURIComponent(id)}/gitea/issues/${n}`),
    pulls: (id: string, state?: 'open' | 'closed') => request<{ repo: string; pulls: PullSummary[] }>(`/apps/${encodeURIComponent(id)}/gitea/pulls${state !== undefined ? `?state=${state}` : ''}`),
    pull: (id: string, n: number) => request<PullDetail>(`/apps/${encodeURIComponent(id)}/gitea/pulls/${n}`),
    /** On an issue or a pull request: they share numbers and a conversation. */
    comment: (id: string, n: number, body: string) => post<void>(`/apps/${encodeURIComponent(id)}/gitea/issues/${n}/comment`, { body }),
  },
  discussions: {
    /** `enabled` false for a repo with discussions turned off. */
    list: (id: string) => request<{ repo: string; enabled: boolean; discussions: DiscussionSummary[] }>(`/apps/${encodeURIComponent(id)}/discussions`),
    get: (id: string, n: number) => request<DiscussionDetail>(`/apps/${encodeURIComponent(id)}/discussions/${n}`),
    /** Posts a reply (204); fetch the discussion again after. */
    reply: (id: string, n: number, body: string) => post<void>(`/apps/${encodeURIComponent(id)}/discussions/${n}/reply`, { body }),
  },
  issues: {
    /** Opens an issue. (Git tab) */
    create: (id: string, body: { title: string; body?: string }) => post<{ number: number; url: string }>(`/apps/${encodeURIComponent(id)}/issues`, body),
    /** Open issues unless `state` says closed. */
    list: (id: string, state?: 'open' | 'closed') =>
      request<{ repo: string; issues: IssueSummary[] }>(`/apps/${encodeURIComponent(id)}/issues${state !== undefined ? `?state=${state}` : ''}`),
    get: (id: string, n: number) => request<IssueDetail>(`/apps/${encodeURIComponent(id)}/issues/${n}`),
    /** A blank comment is a 400 (204 otherwise); refetch the issue after. */
    comment: (id: string, n: number, body: string) => post<void>(`/apps/${encodeURIComponent(id)}/issues/${n}/comment`, { body }),
    close: (id: string, n: number) => post<void>(`/apps/${encodeURIComponent(id)}/issues/${n}/close`),
    reopen: (id: string, n: number) => post<void>(`/apps/${encodeURIComponent(id)}/issues/${n}/reopen`),
  },
  pulls: {
    /** A pull request with its branch, for a chat started on it. */
    get: (id: string, n: number) => request<PullRequestDetail>(`/apps/${encodeURIComponent(id)}/pulls/${n}`),
  },
  deck: {
    /** The app's Deck board; 409 `no-deck-board` for an app with none. */
    board: (id: string) => request<DeckBoardView>(`/apps/${encodeURIComponent(id)}/deck`),
    create: (id: string, body: { stackId: number; title: string; description?: string }) =>
      post<DeckCardDetail>(`/apps/${encodeURIComponent(id)}/deck/cards`, body),
  },
  wiki: {
    /** The page tree under the app's wiki page; 409 `no-wiki-page` for an app with none. */
    tree: (id: string) => request<WikiTree>(`/apps/${encodeURIComponent(id)}/wiki`),
    page: (id: string, pageId: number) => request<WikiPage>(`/apps/${encodeURIComponent(id)}/wiki/pages/${pageId}`),
  },
  links: {
    /** The bookmarks under the app's tag; 409 `no-bookmark-tag` for an app with none. */
    list: (id: string) => request<{ tag: string; bookmarks: Bookmark[] }>(`/apps/${encodeURIComponent(id)}/links`),
    add: (id: string, body: { url: string; title?: string; description?: string; tags?: string[] }) =>
      post<Bookmark>(`/apps/${encodeURIComponent(id)}/links`, body),
    /** `tags` replaces the tag set (the server keeps the app's own tag on it). */
    update: (id: string, bookmarkId: number, body: { url?: string; title?: string; description?: string; tags?: string[] }) =>
      patch<Bookmark>(`/apps/${encodeURIComponent(id)}/links/${bookmarkId}`, body),
    remove: (id: string, bookmarkId: number) => del(`/apps/${encodeURIComponent(id)}/links/${bookmarkId}`),
  },
  /** A folder's entries; the app's root without `path`. A relative path is read inside the root. */
  files: (id: string, path?: string) =>
    request<{ path: string; entries: ViewEntry[] }>(`/apps/${encodeURIComponent(id)}/files${path !== undefined ? `?path=${encodeURIComponent(path)}` : ''}`),
  /** A file's text inside the app's folder, as `view.text` reads one for a chat. */
  text: (id: string, path: string) => request<ViewText>(`/apps/${encodeURIComponent(id)}/text?path=${encodeURIComponent(path)}`),
};

/**
 * The Code tab's terminals (spec 2026-10-21-code-terminal-design; server `routes/terminals.ts`). Only a local server
 * has them: `status()` says whether this one does, and why not.
 */
export const terminalsApi = {
  status: () => request<TerminalStatus>('/terminal/status'),
  list: (appId: string) => request<TerminalInfo[]>(`/apps/${encodeURIComponent(appId)}/terminals`),
  /** The default shell without `shell`. A folder not on this machine is a 409 `not-on-this-machine`. */
  create: (appId: string, body: { shell?: string; cols: number; rows: number }) => post<TerminalInfo>(`/apps/${encodeURIComponent(appId)}/terminals`, body),
  rename: (appId: string, id: string, name: string) => patch<TerminalInfo>(`/apps/${encodeURIComponent(appId)}/terminals/${encodeURIComponent(id)}`, { name }),
  kill: (appId: string, id: string) => del(`/apps/${encodeURIComponent(appId)}/terminals/${encodeURIComponent(id)}`),
  /** At most 64 KiB a call. */
  input: (appId: string, id: string, data: string) => post<void>(`/apps/${encodeURIComponent(appId)}/terminals/${encodeURIComponent(id)}/input`, { data }),
  resize: (appId: string, id: string, cols: number, rows: number) =>
    post<void>(`/apps/${encodeURIComponent(appId)}/terminals/${encodeURIComponent(id)}/resize`, { cols, rows }),
  restart: (appId: string, id: string) => post<TerminalInfo>(`/apps/${encodeURIComponent(appId)}/terminals/${encodeURIComponent(id)}/restart`),
  /** The output after offset `from` (an earlier answer's `next`), for a page that polls; `reset`: start the screen again from `data`. */
  output: (appId: string, id: string, from: number) =>
    request<{ data: string; next: number; reset: boolean; exitCode: number | null }>(
      `/apps/${encodeURIComponent(appId)}/terminals/${encodeURIComponent(id)}/output?from=${from}`
    ),
  /** Not fetched via `request` -- opened by `state/sse.ts`'s streaming reader, for the terminal on screen only. */
  streamUrl: (appId: string, id: string) => streamApiUrl(`/apps/${encodeURIComponent(appId)}/terminals/${encodeURIComponent(id)}/stream`),
};

/** An app's notes (spec 2026-11-05-app-notes-design). */
export const appNotesApi = {
  get: (appId: string) => request<AppNotesView>(`/apps/${appId}/notes`),
  /** The whole page; at most 12,000 characters. */
  save: (appId: string, body: string) => put<AppNotesView>(`/apps/${appId}/notes`, { body }),
  /** Files a fact (typed with # or a model's offer); the server's model picks its heading and the line it replaces. */
  addFact: (appId: string, body: { text: string; section?: string | null; chatId?: string | null }) => post<FactSaved>(`/apps/${appId}/notes/facts`, body),
  editFact: (appId: string, line: string, text: string) => post<AppNotesView>(`/apps/${appId}/notes/facts/edit`, { line, text }),
  moveFact: (appId: string, line: string, section: string) => post<AppNotesView>(`/apps/${appId}/notes/facts/move`, { line, section }),
  /** Takes a filed fact back out and puts back the line it replaced. */
  undoFact: (appId: string, fact: PlacedFact) => post<AppNotesView>(`/apps/${appId}/notes/facts/undo`, { line: fact.line, section: fact.section, replaced: fact.replaced }),
  /** Newest first. */
  versions: (appId: string) => request<AppNotesVersionSummary[]>(`/apps/${appId}/notes/versions`),
  version: (appId: string, versionId: string) => request<AppNotesVersion>(`/apps/${appId}/notes/versions/${versionId}`),
  restore: (appId: string, versionId: string) => post<AppNotesView>(`/apps/${appId}/notes/versions/${versionId}/restore`),
};
