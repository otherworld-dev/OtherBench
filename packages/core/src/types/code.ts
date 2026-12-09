/**
 * Shared shapes for the Code tab's git view (spec 2026-10-20-code-tab-design,
 * Goal 2). They live in core, not in the server's git service, because the web
 * package reads them too and cannot import from the server. The git service's
 * `GitError` class stays in the server; only its code union is shared, so the
 * UI can switch on a failure without knowing how it was raised.
 */

/** One entry from `git status --porcelain=v2`. `index`/`worktree` are git's XY letters, ' ' for unchanged, '?' for untracked. */
export interface GitFileChange {
  path: string;
  /** The path a rename or copy came from. */
  origPath?: string;
  index: string;
  worktree: string;
}

export interface GitStatus {
  /** The current branch's name; for a repo with no commits, the unborn branch's name. null when detached. */
  branch: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitFileChange[];
}

export type GitErrorCode = 'git-missing' | 'not-a-repo' | 'bad-path' | 'bad-branch' | 'bad-remote' | 'bad-commit' | 'git-failed';

/** Failure kinds of the GitHub issues service (spec 2026-10-20-code-tab-design, "Error states"); the `GhError` class stays in the server. */
export type GhErrorCode = 'gh-missing' | 'gh-signed-out' | 'repo-not-found' | 'gh-failed';

/** GitHub or Nextcloud is turned off on this machine (Settings, Features), so the route refused before reaching it. */
export type FeatureOffCode = 'github-off' | 'nextcloud-off';

export interface IssueSummary {
  number: number;
  title: string;
  state: 'open' | 'closed';
  author: string;
  labels: string[];
  comments: number;
  createdAt: string;
  updatedAt: string;
  url: string;
}

export interface IssueDetail extends IssueSummary {
  body: string;
  commentList: { author: string; body: string; createdAt: string }[];
}

/** A pull request, as far as a chat started on it needs (spec 2026-10-29-github-inbox-design). */
export interface PullRequestDetail {
  number: number;
  title: string;
  body: string;
  url: string;
  /** Its head branch. */
  branch: string;
}

// --- App repos and the Git tab (spec 2026-12-08-git-tab-design) -------------------------------------------------

/** One of an app's git remotes, as stored and synced: no credential in the URL (`domain/app-remotes.ts`). */
export interface AppRemote {
  name: string;
  url: string;
}

/** One way a folder's remotes differ from the app's stored ones. */
export interface RemoteDiff {
  name: string;
  /** The folder lacks a stored remote; its URL there is different; or the folder has one that isn't stored. */
  kind: 'missing-here' | 'url-differs' | 'not-stored';
  stored: string | null;
  here: string | null;
}

/** What the app's folder is on this machine, as far as setting its repo up goes. */
export type RepoFolderState =
  /** A repo's top level. `differs` is empty when its remotes match the stored ones. */
  | { state: 'repo'; root: string; remotes: AppRemote[]; differs: RemoteDiff[] }
  /** Nothing there, or an empty folder: a clone can land at `root`. */
  | { state: 'empty'; root: string }
  /** Files, but no repo. */
  | { state: 'not-repo'; root: string }
  /** The folder is in a location this machine has no path for; a clone needs that path first. */
  | { state: 'needs-location'; locationId: string; locationName: string; subpath: string }
  /** The folder is bound to another machine's path; a clone needs a folder here to go under. */
  | { state: 'other-machine'; machine: string; path: string; folderName: string }
  | { state: 'none' };

/** `GET /api/apps/:id/repo`. */
export interface AppRepoState {
  /** The stored remotes that pass the check. */
  remotes: AppRemote[];
  /** The remote a clone would start from, by name; null with no remotes. */
  cloneRemote: string | null;
  folder: RepoFolderState;
  /** A clone of this app is running on this machine. */
  cloning: boolean;
  /** git's latest progress line for that clone ("Receiving objects: 42% ..."); null with none running or nothing said yet. */
  cloneProgress?: string | null;
}

/** One commit in the Git tab's log. */
export interface GitCommit {
  sha: string;
  short: string;
  subject: string;
  author: string;
  /** Unix seconds. */
  at: number;
  /** On no remote yet. */
  unpushed: boolean;
}

/** Where the current branch stands against one remote, from the local remote-tracking refs (as fresh as the last fetch). */
export interface GitRemoteState {
  name: string;
  url: string;
  /** The remote has this branch (as of the last fetch). */
  tracked: boolean;
  /** Commits here that the remote lacks; with `tracked` false, commits on no branch of that remote. */
  ahead: number;
  behind: number;
}

/** `GET /api/apps/:id/git/remotes`. */
export interface GitRemotesView {
  branch: string | null;
  upstream: string | null;
  remotes: GitRemoteState[];
  /** When this folder last fetched (ms), or null if it never has. */
  lastFetchedAt: number | null;
}

/** Stats from the local repo alone, so they work for any remote. */
export interface GitLocalStats {
  commits30d: number;
  /** Commits per week, oldest first, 12 entries, the last being the week ending now. */
  weekly: number[];
  /** Unix seconds; null for a repo with no commits. */
  lastCommitAt: number | null;
  branches: number;
  /** Branches not merged into `defaultBranch`; null when there is no default branch to compare with. */
  unmerged: number | null;
  defaultBranch: string | null;
  /** The newest tag reachable from HEAD and the commits since it; null with no tag. */
  latestTag: { name: string; commitsSince: number } | null;
  /** Lines added and removed in the last 30 days; null when the log was too long to count. */
  lines30d: { added: number; removed: number } | null;
}

export type ChecksState = 'passing' | 'failing' | 'pending' | 'none';

/** Stats that only GitHub has. */
export interface GithubRepoStats {
  openIssues: number;
  openPulls: number;
  checks: ChecksState;
  latestRelease: { tag: string; publishedAt: string } | null;
  discussionsEnabled: boolean;
  defaultBranch: string | null;
}

export interface PullSummary {
  number: number;
  title: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  author: string;
  /** Head and base branches. */
  branch: string;
  base: string;
  checks: ChecksState;
  /** GitHub's review decision, lower-cased: `approved`, `changes_requested`, `review_required`, or ''. */
  review: string;
  comments: number;
  createdAt: string;
  updatedAt: string;
  url: string;
}

export interface PullDetail extends PullSummary {
  body: string;
  commentList: { author: string; body: string; createdAt: string }[];
  /** GitHub's `mergeable`, lower-cased: `mergeable`, `conflicting` or `unknown`. */
  mergeable: string;
}

export type MergeMethod = 'merge' | 'squash' | 'rebase';

export interface DiscussionSummary {
  number: number;
  title: string;
  category: string;
  author: string;
  comments: number;
  /** True or false for a category that takes answers; null elsewhere. */
  answered: boolean | null;
  createdAt: string;
  updatedAt: string;
  url: string;
}

export interface DiscussionDetail extends DiscussionSummary {
  body: string;
  commentList: { author: string; body: string; createdAt: string }[];
}

// --- The Git tab's later views: checks, branches, releases --------------------------------------------------------

/** One GitHub Actions run. `status` and `conclusion` are GitHub's words, lower-cased (`completed` / `success`, ...). */
export interface WorkflowRun {
  id: number;
  title: string;
  workflow: string;
  status: string;
  /** '' while the run hasn't finished. */
  conclusion: string;
  branch: string;
  sha: string;
  event: string;
  createdAt: string;
  updatedAt: string;
  url: string;
}

export interface WorkflowJob {
  name: string;
  status: string;
  conclusion: string;
  startedAt: string;
  completedAt: string;
  url: string;
}

export interface WorkflowRunDetail extends WorkflowRun {
  jobs: WorkflowJob[];
}

/** One local branch, for the Git tab's Branches view. */
export interface GitBranchInfo {
  name: string;
  current: boolean;
  short: string;
  subject: string;
  /** Unix seconds of its last commit. */
  at: number;
  upstream: string | null;
  /** Commits it has that the default branch lacks, and the other way; null with no default branch to compare with. */
  ahead: number | null;
  behind: number | null;
  /** Everything on it is already in the default branch; null with no default branch. */
  merged: boolean | null;
}

/** `GET /api/apps/:id/git/branch-list`. */
export interface GitBranchList {
  /** The branch the others are compared with, as a short name (`main`, `origin/main`); null when there is none. */
  base: string | null;
  branches: GitBranchInfo[];
  /** More branches than were listed. */
  truncated: boolean;
}

export interface ReleaseSummary {
  tag: string;
  name: string;
  draft: boolean;
  prerelease: boolean;
  latest: boolean;
  publishedAt: string;
}

export interface ReleaseDetail extends ReleaseSummary {
  body: string;
  url: string;
  assets: { name: string; size: number; downloads: number; url: string }[];
  /** Commits on this machine's HEAD since the release's tag; null when the folder isn't here or lacks the tag. */
  commitsSince: number | null;
}

// --- Gitea (and Forgejo) issues and pull requests in the Git tab ---------------------------------------------------

/**
 * Why a call to a Gitea server failed: no token saved for its host on this machine, the token refused, the repo or
 * item not there, or anything else (the server unreachable, an answer that wasn't what Gitea sends).
 */
export type GiteaErrorCode = 'gitea-no-token' | 'gitea-auth' | 'gitea-not-found' | 'gitea-failed';

/** `GET /api/apps/:id/gitea`: the app's repo on a Gitea server, and whether this machine has a token for that host. */
export interface AppGiteaInfo {
  host: string;
  owner: string;
  repo: string;
  hasToken: boolean;
  /** The account the saved token belongs to, as the server said when it was saved; null with no token. */
  login: string | null;
}

/** One Gitea host this machine has a token for. The token itself is never sent to the UI. */
export interface GiteaHostView {
  host: string;
  login: string;
}
