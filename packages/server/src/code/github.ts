import { tmpdir } from 'node:os';
import { withoutServerSecrets } from '@otherbench/core/domain/child-env.js';
import { isGithubRepo, ISSUE_LIST_LIMIT } from '@otherbench/core/domain/apps.js';
import { parseNotification } from '@otherbench/core/domain/github-inbox.js';
import type { GithubNotification } from '@otherbench/core/types/overview.js';
import type {
  ChecksState,
  DiscussionDetail,
  DiscussionSummary,
  GhErrorCode,
  GithubRepoStats,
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
import { ExecutableNotFoundError, resolveExecutable } from '@otherbench/tools/mcp/spawn.js';
import { redactUrls } from './git-parse.js';
import { ExecutableMissingError, runProcess, type RunResult } from './process.js';

/**
 * The Code tab's GitHub issues service (spec 2026-10-20-code-tab-design, Goal 3
 * and "Decisions made" on gh): the machine's own `gh`, signed in by the
 * user. OtherBench stores no GitHub token, so there is nothing here to leak and
 * nothing to rotate.
 *
 *  - Runs as a fixed argv list, no shell. The repo ("owner/name") is checked
 *    with isGithubRepo and always passed as `--repo`, so the app folder never
 *    matters and the process runs from a neutral directory.
 *  - An issue number must be a positive integer; a comment body goes on stdin
 *    (`--body-file -`), never into argv.
 *  - Failures become a GhErrorCode: a missing executable, a signed-out gh, an
 *    unknown repo, or anything else with stderr's first line (credentials in
 *    URLs redacted).
 *
 * The service takes an injected Runner so tests never call a real gh.
 */

export type { GhErrorCode, IssueSummary, IssueDetail, PullRequestDetail } from '@otherbench/core/types/code.js';

export class GhError extends Error {
  constructor(
    readonly code: GhErrorCode,
    message: string,
    /** gh's whole stderr, credentials in URLs redacted, for a `gh-failed` the panel shows as-is (spec "Error states"). */
    readonly stderr?: string,
  ) {
    super(message);
    this.name = 'GhError';
  }
}

export type Runner = (args: string[], input?: string) => Promise<RunResult>;

const GH_ENV_EXTRAS: Record<string, string> = {
  GH_PROMPT_DISABLED: '1',
  GH_NO_UPDATE_NOTIFIER: '1',
  NO_COLOR: '1',
};

/** The environment every gh process gets: the server's minus its secrets, plus the no-prompt settings. */
export function ghEnv(base: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  return { ...withoutServerSecrets(base), ...GH_ENV_EXTRAS };
}

const GH_TIMEOUT_MS = 60_000;

const GH_MISSING = 'The GitHub CLI (gh) is not installed, or is not on the PATH.';

/**
 * The default Runner: `gh` run from a neutral folder (every call passes
 * --repo). The executable is resolved once per runner and the path reused, as
 * git.ts does for git: on Windows resolveExecutable walks PATH on disk, too
 * slow to repeat for every issue-list refresh (spec
 * 2026-10-20-code-tab-design, Goal 3). A gh that is not found is not cached, so
 * installing it later works without restarting the server. `resolve` is
 * injectable for tests.
 */
export function ghRunner(resolve: (command: string) => string = resolveExecutable): Runner {
  let ghExe: string | undefined;
  return async (args, input) => {
    if (ghExe === undefined) {
      try {
        ghExe = resolve('gh');
      } catch (err) {
        if (err instanceof ExecutableNotFoundError) throw new GhError('gh-missing', GH_MISSING);
        throw err;
      }
    }
    try {
      return await runProcess(ghExe, args, {
        cwd: tmpdir(),
        env: ghEnv(),
        timeoutMs: GH_TIMEOUT_MS,
        ...(input !== undefined ? { input } : {}),
      });
    } catch (err) {
      if (err instanceof ExecutableMissingError) throw new GhError('gh-missing', GH_MISSING);
      const reason = err instanceof Error ? err.message : String(err);
      throw new GhError('gh-failed', `Could not start gh: ${redactUrls(reason)}`);
    }
  };
}

/** The inbox is read this many at a time, at most INBOX_PAGES times (spec 2026-10-29-github-inbox-design). */
const INBOX_PAGE_SIZE = 50;
const INBOX_PAGES = 2;
const SUMMARY_FIELDS = 'number,title,state,author,labels,comments,createdAt,updatedAt,url';

function firstLine(s: string): string {
  return s.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';
}

interface RawAuthor {
  login?: string;
}
interface RawComment {
  author?: RawAuthor | null;
  body?: string;
  createdAt?: string;
}
interface RawIssue {
  number: number;
  title: string;
  state: string;
  author?: RawAuthor | null;
  closedAt?: string | null;
  labels?: { name: string }[];
  comments?: RawComment[];
  createdAt: string;
  updatedAt: string;
  url: string;
  body?: string;
}

function summary(r: RawIssue): IssueSummary {
  return {
    number: r.number,
    title: r.title,
    state: r.state.toLowerCase() === 'closed' ? 'closed' : 'open',
    author: r.author?.login ?? '',
    labels: (r.labels ?? []).map((l) => l.name),
    comments: (r.comments ?? []).length,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    url: r.url,
  };
}

/** What githubService returns; the container's `github` is one of these. */
export type GithubService = ReturnType<typeof githubService>;

export function githubService(run: Runner) {
  async function gh(args: string[], input?: string): Promise<string> {
    let r: RunResult;
    try {
      r = await run(args, input);
    } catch (err) {
      if (err instanceof ExecutableMissingError) throw new GhError('gh-missing', GH_MISSING);
      if (err instanceof GhError) throw err;
      // An injected runner's spawn failure other than a missing gh (EINVAL, EACCES...): still gh-failed, as git.ts
      // does for git, never a raw error the route would answer with a 500.
      const reason = err instanceof Error ? err.message : String(err);
      throw new GhError('gh-failed', `Could not start gh: ${redactUrls(reason)}`);
    }
    if (r.timedOut) throw new GhError('gh-failed', `gh ${args[0] ?? ''} ${args[1] ?? ''} timed out.`, redactUrls(r.stderr));
    if (r.code !== 0) {
      const stderr = redactUrls(r.stderr);
      if (/gh auth login|not logged in|authentication/i.test(stderr)) {
        throw new GhError('gh-signed-out', 'The GitHub CLI is not signed in. Run `gh auth login` in a terminal.');
      }
      if (/Could not resolve to a Repository|not found/i.test(stderr)) throw new GhError('repo-not-found', 'That repository was not found on GitHub.');
      throw new GhError('gh-failed', firstLine(stderr) || `gh ${args[0] ?? ''} ${args[1] ?? ''} failed.`, stderr);
    }
    return r.stdout;
  }

  const checkRepo = (repo: string): void => {
    if (!isGithubRepo(repo)) throw new GhError('repo-not-found', `"${repo}" is not a GitHub repository (owner/name).`);
  };
  const checkNumber = (n: number): void => {
    if (!Number.isInteger(n) || n <= 0) throw new GhError('gh-failed', `"${String(n)}" is not a valid issue number.`);
  };
  const checkThreadId = (id: string): void => {
    if (!/^\d+$/.test(id)) throw new GhError('gh-failed', `"${id}" is not a notification thread id.`);
  };
  const parse = <T>(text: string): T => {
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new GhError('gh-failed', 'gh returned output that was not valid JSON.');
    }
  };

  return {
    async list(repo: string, state: 'open' | 'closed'): Promise<IssueSummary[]> {
      checkRepo(repo);
      const out = await gh(['issue', 'list', '--repo', repo, '--state', state, '--limit', String(ISSUE_LIST_LIMIT), '--json', SUMMARY_FIELDS]);
      return parse<RawIssue[]>(out)
        .map(summary)
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    },
    /**
     * The user's notifications inbox as GitHub's web inbox shows it: read and unread, everything not marked
     * Done, newest updated first. At most INBOX_PAGES pages; `more` when the last one read was full.
     */
    async notifications(): Promise<{ list: GithubNotification[]; more: boolean }> {
      const list: GithubNotification[] = [];
      for (let page = 1; page <= INBOX_PAGES; page++) {
        const raw = parse<unknown>(await gh(['api', `notifications?all=true&per_page=${INBOX_PAGE_SIZE}&page=${page}`]));
        if (!Array.isArray(raw)) throw new GhError('gh-failed', 'gh did not return a list of notifications.');
        for (const entry of raw) {
          const n = parseNotification(entry);
          if (n !== null) list.push(n);
        }
        if (raw.length < INBOX_PAGE_SIZE) return { list, more: false };
      }
      return { list, more: true };
    },
    /** GitHub's Done: the thread leaves the inbox for the Done list. */
    async markDone(id: string): Promise<void> {
      checkThreadId(id);
      await gh(['api', '-X', 'DELETE', `notifications/threads/${id}`]);
    },
    async markRead(id: string): Promise<void> {
      checkThreadId(id);
      await gh(['api', '-X', 'PATCH', `notifications/threads/${id}`]);
    },
    /** A pull request, for a chat started on it: its branch goes into the composer. */
    async pr(repo: string, n: number): Promise<PullRequestDetail> {
      checkRepo(repo);
      checkNumber(n);
      const r = parse<{ number: number; title: string; body?: string; url: string; headRefName?: string }>(
        await gh(['pr', 'view', String(n), '--repo', repo, '--json', 'number,title,body,url,headRefName'])
      );
      return { number: r.number, title: r.title, body: r.body ?? '', url: r.url, branch: r.headRefName ?? '' };
    },
    /** The account gh is signed in as. */
    async login(): Promise<string> {
      const login = (await gh(['api', 'user', '--jq', '.login'])).trim();
      if (login === '') throw new GhError('gh-failed', 'gh did not report a signed-in user.');
      return login;
    },
    async view(repo: string, n: number): Promise<IssueDetail> {
      checkRepo(repo);
      checkNumber(n);
      const out = await gh(['issue', 'view', String(n), '--repo', repo, '--json', `${SUMMARY_FIELDS},body`]);
      const r = parse<RawIssue>(out);
      return {
        ...summary(r),
        body: r.body ?? '',
        commentList: (r.comments ?? []).map((c) => ({ author: c.author?.login ?? '', body: c.body ?? '', createdAt: c.createdAt ?? '' })),
      };
    },
    async comment(repo: string, n: number, body: string): Promise<void> {
      checkRepo(repo);
      checkNumber(n);
      await gh(['issue', 'comment', String(n), '--repo', repo, '--body-file', '-'], body);
    },
    async close(repo: string, n: number): Promise<void> {
      checkRepo(repo);
      checkNumber(n);
      await gh(['issue', 'close', String(n), '--repo', repo]);
    },
    async reopen(repo: string, n: number): Promise<void> {
      checkRepo(repo);
      checkNumber(n);
      await gh(['issue', 'reopen', String(n), '--repo', repo]);
    },

    // --- The Git tab (spec 2026-12-08-git-tab-design) ----------------------------------------------------------

    /** Opens an issue; the body goes on stdin. Answers its number, read from the URL gh prints. */
    async issueCreate(repo: string, title: string, body: string): Promise<{ number: number; url: string }> {
      checkRepo(repo);
      checkTitle(title);
      return createdFrom(await gh(['issue', 'create', '--repo', repo, '--title', title, '--body-file', '-'], body), 'issues');
    },

    async prs(repo: string, state: 'open' | 'closed'): Promise<PullSummary[]> {
      checkRepo(repo);
      const out = await gh(['pr', 'list', '--repo', repo, '--state', state, '--limit', String(ISSUE_LIST_LIMIT), '--json', PR_FIELDS]);
      return parse<RawPull[]>(out)
        .map(pullSummary)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    },

    async prView(repo: string, n: number): Promise<PullDetail> {
      checkRepo(repo);
      checkNumber(n);
      const r = parse<RawPull>(await gh(['pr', 'view', String(n), '--repo', repo, '--json', `${PR_FIELDS},body,mergeable`]));
      return {
        ...pullSummary(r),
        body: r.body ?? '',
        mergeable: (r.mergeable ?? 'unknown').toLowerCase(),
        commentList: (r.comments ?? []).map((c) => ({ author: c.author?.login ?? '', body: c.body ?? '', createdAt: c.createdAt ?? '' })),
      };
    },

    async prComment(repo: string, n: number, body: string): Promise<void> {
      checkRepo(repo);
      checkNumber(n);
      await gh(['pr', 'comment', String(n), '--repo', repo, '--body-file', '-'], body);
    },

    async prClose(repo: string, n: number): Promise<void> {
      checkRepo(repo);
      checkNumber(n);
      await gh(['pr', 'close', String(n), '--repo', repo]);
    },

    async prReopen(repo: string, n: number): Promise<void> {
      checkRepo(repo);
      checkNumber(n);
      await gh(['pr', 'reopen', String(n), '--repo', repo]);
    },

    /** Merges it the way asked. gh refuses one that can't be merged, and its message is shown as-is. */
    async prMerge(repo: string, n: number, method: MergeMethod): Promise<void> {
      checkRepo(repo);
      checkNumber(n);
      if (method !== 'merge' && method !== 'squash' && method !== 'rebase') throw new GhError('gh-failed', `"${String(method)}" is not a way to merge.`);
      await gh(['pr', 'merge', String(n), '--repo', repo, `--${method}`]);
    },

    /** Opens a pull request from `head` into `base`; both are branch names on the repo, already pushed. */
    async prCreate(repo: string, pr: { title: string; body: string; head: string; base: string; draft?: boolean }): Promise<{ number: number; url: string }> {
      checkRepo(repo);
      checkTitle(pr.title);
      checkBranchName(pr.head);
      checkBranchName(pr.base);
      const args = ['pr', 'create', '--repo', repo, '--head', pr.head, '--base', pr.base, '--title', pr.title, '--body-file', '-'];
      if (pr.draft === true) args.push('--draft');
      return createdFrom(await gh(args, pr.body), 'pull');
    },

    /** The repo's newest discussions. `enabled` false, with none, for a repo that has discussions turned off. */
    async discussions(repo: string): Promise<{ enabled: boolean; discussions: DiscussionSummary[] }> {
      checkRepo(repo);
      const [owner, name] = repo.split('/') as [string, string];
      const data = graphqlData<{ repository: { hasDiscussionsEnabled?: boolean; discussions?: { nodes?: (RawDiscussion | null)[] } } | null }>(
        await gh(['api', 'graphql', '-f', `query=${DISCUSSIONS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`])
      );
      if (!data.repository) throw new GhError('repo-not-found', 'That repository was not found on GitHub.');
      const enabled = data.repository.hasDiscussionsEnabled === true;
      const nodes = (data.repository.discussions?.nodes ?? []).filter((d): d is RawDiscussion => d !== null);
      return { enabled, discussions: enabled ? nodes.map(discussionSummary) : [] };
    },

    async discussion(repo: string, n: number): Promise<DiscussionDetail> {
      checkRepo(repo);
      checkNumber(n);
      const [owner, name] = repo.split('/') as [string, string];
      const data = graphqlData<{ repository: { discussion?: (RawDiscussion & { body?: string; commentList?: { nodes?: (RawComment | null)[] } }) | null } | null }>(
        await gh(['api', 'graphql', '-f', `query=${DISCUSSION_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${n}`])
      );
      const d = data.repository?.discussion;
      if (!d) throw new GhError('gh-failed', `There is no discussion #${n} in ${repo}.`);
      return {
        ...discussionSummary(d),
        body: d.body ?? '',
        commentList: (d.commentList?.nodes ?? []).filter((c): c is RawComment => c !== null).map((c) => ({ author: c.author?.login ?? '', body: c.body ?? '', createdAt: c.createdAt ?? '' })),
      };
    },

    /**
     * Replies to a discussion. Its node id is looked up first; the reply then goes to GitHub as the JSON body of the
     * request, on stdin, so its text is never part of a command line or of the query.
     */
    async discussionReply(repo: string, n: number, body: string): Promise<void> {
      checkRepo(repo);
      checkNumber(n);
      if (body.trim() === '') throw new GhError('gh-failed', 'A reply needs some text.');
      const [owner, name] = repo.split('/') as [string, string];
      const found = graphqlData<{ repository: { discussion?: { id?: string } | null } | null }>(
        await gh(['api', 'graphql', '-f', `query=${DISCUSSION_ID_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${n}`])
      );
      const id = found.repository?.discussion?.id;
      if (!id) throw new GhError('gh-failed', `There is no discussion #${n} in ${repo}.`);
      graphqlData<unknown>(await gh(['api', 'graphql', '--input', '-'], JSON.stringify({ query: DISCUSSION_REPLY_MUTATION, variables: { id, body } })));
    },

    /**
     * What only GitHub knows for the Git tab's stats, in one call: open issue and pull request counts, the latest
     * release, and the checks on `branch` (the folder's current branch; none when GitHub doesn't have it).
     */
    async repoStats(repo: string, branch: string | null): Promise<GithubRepoStats> {
      checkRepo(repo);
      const [owner, name] = repo.split('/') as [string, string];
      // A branch name is only ever a GraphQL variable's value, never part of the query.
      const ref = branch !== null && branch !== '' && !branch.includes('\0') ? `refs/heads/${branch}` : 'refs/heads/-';
      const data = graphqlData<{ repository: RawRepoStats | null }>(
        await gh(['api', 'graphql', '-f', `query=${STATS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `ref=${ref}`])
      );
      const r = data.repository;
      if (!r) throw new GhError('repo-not-found', 'That repository was not found on GitHub.');
      return {
        openIssues: r.issues?.totalCount ?? 0,
        openPulls: r.pullRequests?.totalCount ?? 0,
        checks: rollupState(r.ref?.target?.statusCheckRollup?.state),
        latestRelease: r.latestRelease?.tagName ? { tag: r.latestRelease.tagName, publishedAt: r.latestRelease.publishedAt ?? '' } : null,
        discussionsEnabled: r.hasDiscussionsEnabled === true,
        defaultBranch: r.defaultBranchRef?.name ?? null,
      };
    },

    // --- Checks: GitHub Actions runs ----------------------------------------------------------------------------

    /** The repo's newest workflow runs, for one branch or (with null) all of them. */
    async runs(repo: string, branch: string | null): Promise<WorkflowRun[]> {
      checkRepo(repo);
      const args = ['run', 'list', '--repo', repo, '--limit', String(RUN_LIST_LIMIT), '--json', RUN_FIELDS];
      if (branch !== null) {
        checkBranchName(branch);
        args.push('--branch', branch);
      }
      return parse<RawRun[]>(await gh(args)).map(workflowRun);
    },

    /** One run with its jobs. */
    async run(repo: string, id: number): Promise<WorkflowRunDetail> {
      checkRepo(repo);
      checkNumber(id);
      const r = parse<RawRun>(await gh(['run', 'view', String(id), '--repo', repo, '--json', `${RUN_FIELDS},jobs`]));
      return {
        ...workflowRun(r),
        jobs: (r.jobs ?? []).map((j) => ({
          name: j.name ?? '',
          status: (j.status ?? '').toLowerCase(),
          conclusion: (j.conclusion ?? '').toLowerCase(),
          startedAt: j.startedAt ?? '',
          completedAt: j.completedAt ?? '',
          url: j.url ?? '',
        })),
      };
    },

    /** Runs it again: every job, or with `failedOnly` just the ones that failed. */
    async runRerun(repo: string, id: number, failedOnly: boolean): Promise<void> {
      checkRepo(repo);
      checkNumber(id);
      await gh(['run', 'rerun', String(id), '--repo', repo, ...(failedOnly ? ['--failed'] : [])]);
    },

    // --- Releases (read-only) -----------------------------------------------------------------------------------

    async releases(repo: string): Promise<ReleaseSummary[]> {
      checkRepo(repo);
      const out = await gh(['release', 'list', '--repo', repo, '--limit', String(RELEASE_LIST_LIMIT), '--json', RELEASE_FIELDS]);
      return parse<RawRelease[]>(out).map(releaseSummary);
    },

    /** One release with its notes and files. `commitsSince` is the caller's to fill in from the folder. */
    async release(repo: string, tag: string): Promise<ReleaseDetail> {
      checkRepo(repo);
      checkTag(tag);
      const r = parse<RawRelease>(await gh(['release', 'view', tag, '--repo', repo, '--json', `${RELEASE_VIEW_FIELDS},body,url,assets`]));
      return {
        ...releaseSummary(r),
        body: r.body ?? '',
        url: r.url ?? '',
        assets: (r.assets ?? []).map((a) => ({ name: a.name ?? '', size: a.size ?? 0, downloads: a.downloadCount ?? 0, url: a.url ?? '' })),
        commitsSince: null,
      };
    },
  };

  /** `gh api graphql` answers `{ data, errors }`; errors with no data is a failure with GitHub's own first message. */
  function graphqlData<T>(out: string): T {
    const body = parse<{ data?: T | null; errors?: { message?: string }[] }>(out);
    if (body.data === undefined || body.data === null) throw new GhError('gh-failed', body.errors?.[0]?.message ?? 'GitHub returned no data.');
    return body.data;
  }
}

const RELEASE_LIST_LIMIT = 30;
const RELEASE_FIELDS = 'tagName,name,isDraft,isPrerelease,isLatest,publishedAt';
/** `gh release view` has no `isLatest`; the list says which one is. */
const RELEASE_VIEW_FIELDS = 'tagName,name,isDraft,isPrerelease,publishedAt';

interface RawRelease {
  tagName?: string;
  name?: string;
  isDraft?: boolean;
  isPrerelease?: boolean;
  isLatest?: boolean;
  publishedAt?: string | null;
  body?: string;
  url?: string;
  assets?: { name?: string; size?: number; downloadCount?: number; url?: string }[];
}

function releaseSummary(r: RawRelease): ReleaseSummary {
  return { tag: r.tagName ?? '', name: r.name ?? '', draft: r.isDraft === true, prerelease: r.isPrerelease === true, latest: r.isLatest === true, publishedAt: r.publishedAt ?? '' };
}

/** A tag as the one argument after `gh release view`: never a leading `-`, no spaces or control characters. */
function checkTag(tag: string): void {
  if (tag === '' || tag.startsWith('-') || tag.length > 255 || /[\0-\x20\x7f]/.test(tag)) throw new GhError('gh-failed', `"${tag}" is not a release tag.`);
}

const RUN_LIST_LIMIT = 30;
const RUN_FIELDS = 'databaseId,displayTitle,workflowName,status,conclusion,headBranch,headSha,event,createdAt,updatedAt,url';

interface RawRun {
  databaseId: number;
  displayTitle?: string;
  workflowName?: string;
  status?: string;
  conclusion?: string | null;
  headBranch?: string;
  headSha?: string;
  event?: string;
  createdAt?: string;
  updatedAt?: string;
  url?: string;
  jobs?: { name?: string; status?: string; conclusion?: string | null; startedAt?: string; completedAt?: string; url?: string }[];
}

function workflowRun(r: RawRun): WorkflowRun {
  return {
    id: r.databaseId,
    title: r.displayTitle ?? '',
    workflow: r.workflowName ?? '',
    status: (r.status ?? '').toLowerCase(),
    conclusion: (r.conclusion ?? '').toLowerCase(),
    branch: r.headBranch ?? '',
    sha: r.headSha ?? '',
    event: r.event ?? '',
    createdAt: r.createdAt ?? '',
    updatedAt: r.updatedAt ?? '',
    url: r.url ?? '',
  };
}

const PR_FIELDS = 'number,title,state,isDraft,author,headRefName,baseRefName,createdAt,updatedAt,url,reviewDecision,statusCheckRollup,comments';

interface RawCheck {
  /** A check run's. */
  status?: string;
  conclusion?: string;
  /** A commit status's. */
  state?: string;
}
interface RawPull {
  number: number;
  title: string;
  state: string;
  isDraft?: boolean;
  author?: RawAuthor | null;
  headRefName?: string;
  baseRefName?: string;
  createdAt: string;
  updatedAt: string;
  url: string;
  reviewDecision?: string | null;
  statusCheckRollup?: RawCheck[] | null;
  comments?: RawComment[];
  body?: string;
  mergeable?: string;
}
interface RawDiscussion {
  number: number;
  title: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  author?: RawAuthor | null;
  category?: { name?: string; isAnswerable?: boolean } | null;
  isAnswered?: boolean | null;
  comments?: { totalCount?: number } | null;
}
interface RawRepoStats {
  hasDiscussionsEnabled?: boolean;
  issues?: { totalCount?: number };
  pullRequests?: { totalCount?: number };
  latestRelease?: { tagName?: string; publishedAt?: string } | null;
  defaultBranchRef?: { name?: string } | null;
  ref?: { target?: { statusCheckRollup?: { state?: string } | null } | null } | null;
}

const BAD_CONCLUSIONS = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR']);

/** A pull request's checks as one word: failing if any failed, else pending if any is still running, else passing. */
export function checksOf(rollup: RawCheck[] | null | undefined): ChecksState {
  if (!rollup || rollup.length === 0) return 'none';
  let pending = false;
  for (const c of rollup) {
    const result = (c.conclusion || c.state || '').toUpperCase();
    if (BAD_CONCLUSIONS.has(result)) return 'failing';
    if (result === '' || result === 'PENDING' || result === 'EXPECTED' || (c.status !== undefined && c.status.toUpperCase() !== 'COMPLETED')) pending = true;
  }
  return pending ? 'pending' : 'passing';
}

/** GraphQL's rollup state for a commit, as the same word. */
function rollupState(state: string | undefined): ChecksState {
  const s = (state ?? '').toUpperCase();
  if (s === 'SUCCESS') return 'passing';
  if (s === 'FAILURE' || s === 'ERROR') return 'failing';
  if (s === 'PENDING' || s === 'EXPECTED') return 'pending';
  return 'none';
}

function pullSummary(r: RawPull): PullSummary {
  const state = r.state.toLowerCase();
  return {
    number: r.number,
    title: r.title,
    state: state === 'merged' ? 'merged' : state === 'closed' ? 'closed' : 'open',
    draft: r.isDraft === true,
    author: r.author?.login ?? '',
    branch: r.headRefName ?? '',
    base: r.baseRefName ?? '',
    checks: checksOf(r.statusCheckRollup),
    review: (r.reviewDecision ?? '').toLowerCase(),
    comments: (r.comments ?? []).length,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    url: r.url,
  };
}

function discussionSummary(d: RawDiscussion): DiscussionSummary {
  return {
    number: d.number,
    title: d.title,
    category: d.category?.name ?? '',
    author: d.author?.login ?? '',
    comments: d.comments?.totalCount ?? 0,
    answered: d.category?.isAnswerable === true ? d.isAnswered === true : null,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    url: d.url,
  };
}

/** A title is one argv value after `--title`, so only an empty one, a NUL or a newline is refused. */
function checkTitle(title: string): void {
  if (title.trim() === '' || /[\0\n\r]/.test(title) || title.length > 256) throw new GhError('gh-failed', 'A title is one line of 1 to 256 characters.');
}

/** A branch name as an argv value after `--head`/`--base`: no leading `-`, no spaces or control characters. */
function checkBranchName(name: string): void {
  if (name === '' || name.startsWith('-') || name.length > 255 || /[\0-\x20\x7f~^:?*[\\]/.test(name) || name.includes('..')) {
    throw new GhError('gh-failed', `"${name}" is not a branch name.`);
  }
}

/** The number and URL of what `gh issue create` or `gh pr create` made: its last line of output is the URL. */
function createdFrom(out: string, segment: 'issues' | 'pull'): { number: number; url: string } {
  const url = out.split('\n').map((l) => l.trim()).filter((l) => l !== '').at(-1) ?? '';
  const m = new RegExp(`^https://[^\\s]+/${segment}/(\\d+)$`).exec(url);
  if (!m) throw new GhError('gh-failed', 'gh did not say what it created.');
  return { number: Number(m[1]), url };
}

const DISCUSSION_FIELDS = 'number title url createdAt updatedAt isAnswered author { login } category { name isAnswerable } comments { totalCount }';
const DISCUSSIONS_QUERY = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { hasDiscussionsEnabled discussions(first: 50, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${DISCUSSION_FIELDS} } } } }`;
const DISCUSSION_QUERY = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { discussion(number: $number) { ${DISCUSSION_FIELDS} body commentList: comments(first: 50) { nodes { body createdAt author { login } } } } } }`;
const DISCUSSION_ID_QUERY = 'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { discussion(number: $number) { id } } }';
const DISCUSSION_REPLY_MUTATION = 'mutation($id: ID!, $body: String!) { addDiscussionComment(input: { discussionId: $id, body: $body }) { comment { id } } }';
const STATS_QUERY =
  'query($owner: String!, $name: String!, $ref: String!) { repository(owner: $owner, name: $name) { hasDiscussionsEnabled issues(states: OPEN) { totalCount } pullRequests(states: OPEN) { totalCount } latestRelease { tagName publishedAt } defaultBranchRef { name } ref(qualifiedName: $ref) { target { ... on Commit { statusCheckRollup { state } } } } } }';
