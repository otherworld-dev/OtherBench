import { describe, expect, it } from 'vitest';
import type { RunResult } from '../../src/code/process.js';
import { GhError, checksOf, githubService, type Runner } from '../../src/code/github.js';

/** The Git tab's gh calls (spec 2026-12-08-git-tab-design), with an injected runner: no real gh. */

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '', timedOut: false, truncated: false });

function fake(result: RunResult) {
  const calls: { args: string[]; input?: string }[] = [];
  const run: Runner = async (args, input) => {
    calls.push({ args, ...(input !== undefined ? { input } : {}) });
    return result;
  };
  return { run, calls };
}
async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return e instanceof GhError ? e.code : `other:${String(e)}`;
  }
  return 'none';
}

const pull = (n: number, over: Record<string, unknown> = {}) => ({
  number: n,
  title: `pr ${n}`,
  state: 'OPEN',
  isDraft: false,
  author: { login: 'alex' },
  headRefName: 'feat/x',
  baseRefName: 'dev',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: `2026-01-0${n}T00:00:00Z`,
  url: `https://github.com/o/r/pull/${n}`,
  reviewDecision: 'APPROVED',
  statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
  comments: [{ author: { login: 'x' }, body: 'hi', createdAt: '2026-01-02T00:00:00Z' }],
  ...over,
});

describe('checksOf', () => {
  it('is failing if any failed, else pending if any still runs, else passing, and none with no checks', () => {
    expect(checksOf(null)).toBe('none');
    expect(checksOf([])).toBe('none');
    expect(checksOf([{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { state: 'SUCCESS' }])).toBe('passing');
    expect(checksOf([{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS', conclusion: '' }])).toBe('pending');
    expect(checksOf([{ status: 'IN_PROGRESS' }, { status: 'COMPLETED', conclusion: 'FAILURE' }])).toBe('failing');
    expect(checksOf([{ state: 'PENDING' }])).toBe('pending');
    expect(checksOf([{ state: 'ERROR' }])).toBe('failing');
    expect(checksOf([{ status: 'COMPLETED', conclusion: 'SKIPPED' }])).toBe('passing');
  });
});

describe('pull requests', () => {
  it('prs maps fields and sorts by the latest update', async () => {
    const f = fake(ok(JSON.stringify([pull(1), pull(3, { isDraft: true, statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }], reviewDecision: null })])));
    const out = await githubService(f.run).prs('o/r', 'open');
    expect(out.map((p) => p.number)).toEqual([3, 1]);
    expect(out[0]).toMatchObject({ draft: true, checks: 'failing', review: '', branch: 'feat/x', base: 'dev', state: 'open', comments: 1 });
    expect(out[1]).toMatchObject({ draft: false, checks: 'passing', review: 'approved', author: 'alex' });
    expect(f.calls[0]!.args.slice(0, 6)).toEqual(['pr', 'list', '--repo', 'o/r', '--state', 'open']);
  });

  it('prView adds the body, comments and whether it can be merged', async () => {
    const f = fake(ok(JSON.stringify(pull(2, { body: 'B', mergeable: 'CONFLICTING', state: 'MERGED' }))));
    const d = await githubService(f.run).prView('o/r', 2);
    expect(d).toMatchObject({ body: 'B', mergeable: 'conflicting', state: 'merged' });
    expect(d.commentList).toEqual([{ author: 'x', body: 'hi', createdAt: '2026-01-02T00:00:00Z' }]);
  });

  it('a comment and a new pull request send their text on stdin, never in argv', async () => {
    const f = fake(ok('https://github.com/o/r/pull/9\n'));
    const gh = githubService(f.run);
    await gh.prComment('o/r', 4, 'secret body');
    expect(f.calls[0]).toEqual({ args: ['pr', 'comment', '4', '--repo', 'o/r', '--body-file', '-'], input: 'secret body' });
    const made = await gh.prCreate('o/r', { title: 'Add units', body: 'the body', head: 'feat/units', base: 'dev', draft: true });
    expect(made).toEqual({ number: 9, url: 'https://github.com/o/r/pull/9' });
    expect(f.calls[1]).toEqual({ args: ['pr', 'create', '--repo', 'o/r', '--head', 'feat/units', '--base', 'dev', '--title', 'Add units', '--body-file', '-', '--draft'], input: 'the body' });
  });

  it('prMerge passes only a known method', async () => {
    const f = fake(ok(''));
    const gh = githubService(f.run);
    await gh.prMerge('o/r', 5, 'squash');
    expect(f.calls[0]!.args).toEqual(['pr', 'merge', '5', '--repo', 'o/r', '--squash']);
    expect(await code(gh.prMerge('o/r', 5, '--admin' as never))).toBe('gh-failed');
    expect(f.calls).toHaveLength(1);
  });

  it('refuses a branch name or title that could be read as an option, and a bad repo or number, without running gh', async () => {
    const f = fake(ok(''));
    const gh = githubService(f.run);
    expect(await code(gh.prCreate('o/r', { title: 't', body: '', head: '--repo=evil/x', base: 'dev' }))).toBe('gh-failed');
    expect(await code(gh.prCreate('o/r', { title: 't', body: '', head: 'a', base: 'has space' }))).toBe('gh-failed');
    expect(await code(gh.prCreate('o/r', { title: 'two\nlines', body: '', head: 'a', base: 'b' }))).toBe('gh-failed');
    expect(await code(gh.prCreate('o/r', { title: '  ', body: '', head: 'a', base: 'b' }))).toBe('gh-failed');
    expect(await code(gh.prs('not a repo', 'open'))).toBe('repo-not-found');
    expect(await code(gh.prClose('o/r', -1))).toBe('gh-failed');
    expect(await code(gh.prReopen('o/r', 1.5))).toBe('gh-failed');
    expect(f.calls).toEqual([]);
  });
});

describe('issueCreate', () => {
  it('reads the new number from the URL gh prints', async () => {
    const f = fake(ok('\nCreating issue in o/r\n\nhttps://github.com/o/r/issues/42\n'));
    expect(await githubService(f.run).issueCreate('o/r', 'Broken', 'steps')).toEqual({ number: 42, url: 'https://github.com/o/r/issues/42' });
    expect(f.calls[0]).toEqual({ args: ['issue', 'create', '--repo', 'o/r', '--title', 'Broken', '--body-file', '-'], input: 'steps' });
  });

  it('fails when gh did not print a URL', async () => {
    expect(await code(githubService(fake(ok('done')).run).issueCreate('o/r', 'Broken', ''))).toBe('gh-failed');
  });
});

describe('discussions', () => {
  const node = (n: number, over: Record<string, unknown> = {}) => ({
    number: n,
    title: `d${n}`,
    url: `https://github.com/o/r/discussions/${n}`,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
    isAnswered: false,
    author: { login: 'alex' },
    category: { name: 'Q&A', isAnswerable: true },
    comments: { totalCount: 4 },
    ...over,
  });

  it('lists them through graphql with the owner and name as variables', async () => {
    const f = fake(ok(JSON.stringify({ data: { repository: { hasDiscussionsEnabled: true, discussions: { nodes: [node(1), null, node(2, { category: { name: 'Ideas', isAnswerable: false }, isAnswered: null })] } } } })));
    const out = await githubService(f.run).discussions('o/r');
    expect(out.enabled).toBe(true);
    expect(out.discussions).toEqual([
      expect.objectContaining({ number: 1, category: 'Q&A', answered: false, comments: 4, author: 'alex' }),
      expect.objectContaining({ number: 2, category: 'Ideas', answered: null }),
    ]);
    const args = f.calls[0]!.args;
    expect(args.slice(0, 3)).toEqual(['api', 'graphql', '-f']);
    expect(args).toContain('owner=o');
    expect(args).toContain('name=r');
    // Nothing from the repo is ever part of the query text.
    expect(args[3]).not.toContain('o/r');
  });

  it('says so, with none, for a repo that has discussions off', async () => {
    const f = fake(ok(JSON.stringify({ data: { repository: { hasDiscussionsEnabled: false, discussions: { nodes: [] } } } })));
    expect(await githubService(f.run).discussions('o/r')).toEqual({ enabled: false, discussions: [] });
  });

  it('one discussion carries its body and comments', async () => {
    const f = fake(ok(JSON.stringify({ data: { repository: { discussion: { ...node(7), body: 'Q', commentList: { nodes: [{ body: 'A', createdAt: '2026-01-03T00:00:00Z', author: { login: 'sam' } }] } } } } })));
    const d = await githubService(f.run).discussion('o/r', 7);
    expect(d).toMatchObject({ number: 7, body: 'Q', commentList: [{ author: 'sam', body: 'A', createdAt: '2026-01-03T00:00:00Z' }] });
    expect(f.calls[0]!.args.slice(-2)).toEqual(['-F', 'number=7']);
  });

  it('a reply looks the discussion up, then sends its text as the request body on stdin', async () => {
    const calls: { args: string[]; input?: string }[] = [];
    const answers = [JSON.stringify({ data: { repository: { discussion: { id: 'D_kwDOabc' } } } }), JSON.stringify({ data: { addDiscussionComment: { comment: { id: 'DC_1' } } } })];
    const run: Runner = async (args, input) => {
      calls.push({ args, ...(input !== undefined ? { input } : {}) });
      return ok(answers[calls.length - 1] ?? '{}');
    };
    const text = 'Thanks, try "v2" & see --help\nsecond line';
    await githubService(run).discussionReply('o/r', 7, text);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.args.slice(-2)).toEqual(['-F', 'number=7']);
    expect(calls[1]!.args).toEqual(['api', 'graphql', '--input', '-']);
    const sent = JSON.parse(calls[1]!.input ?? '{}') as { query: string; variables: { id: string; body: string } };
    expect(sent.variables).toEqual({ id: 'D_kwDOabc', body: text });
    // The text is a variable's value, never part of the query or of argv.
    expect(sent.query).not.toContain('Thanks');
    expect(calls.flatMap((c) => c.args).join(' ')).not.toContain('Thanks');
  });

  it('a reply to a discussion that is not there, or an empty one, posts nothing', async () => {
    const f = fake(ok(JSON.stringify({ data: { repository: { discussion: null } } })));
    expect(await code(githubService(f.run).discussionReply('o/r', 3, 'hello'))).toBe('gh-failed');
    expect(f.calls).toHaveLength(1);
    const g = fake(ok('{}'));
    expect(await code(githubService(g.run).discussionReply('o/r', 3, '   '))).toBe('gh-failed');
    expect(g.calls).toEqual([]);
  });

  it('a missing repo or discussion, or an errors-only answer, is a failure with a code', async () => {
    expect(await code(githubService(fake(ok(JSON.stringify({ data: { repository: null } }))).run).discussions('o/r'))).toBe('repo-not-found');
    expect(await code(githubService(fake(ok(JSON.stringify({ data: { repository: { discussion: null } } }))).run).discussion('o/r', 3))).toBe('gh-failed');
    expect(await code(githubService(fake(ok(JSON.stringify({ errors: [{ message: 'rate limited' }] }))).run).discussions('o/r'))).toBe('gh-failed');
    expect(await code(githubService(fake(ok('not json')).run).discussions('o/r'))).toBe('gh-failed');
  });
});

describe('repoStats', () => {
  it('maps the counts, release and checks, with the branch as a variable', async () => {
    const f = fake(
      ok(
        JSON.stringify({
          data: {
            repository: {
              hasDiscussionsEnabled: true,
              issues: { totalCount: 12 },
              pullRequests: { totalCount: 3 },
              latestRelease: { tagName: 'v0.3.0', publishedAt: '2026-11-01T00:00:00Z' },
              defaultBranchRef: { name: 'main' },
              ref: { target: { statusCheckRollup: { state: 'SUCCESS' } } },
            },
          },
        })
      )
    );
    expect(await githubService(f.run).repoStats('o/r', 'dev')).toEqual({
      openIssues: 12,
      openPulls: 3,
      checks: 'passing',
      latestRelease: { tag: 'v0.3.0', publishedAt: '2026-11-01T00:00:00Z' },
      discussionsEnabled: true,
      defaultBranch: 'main',
    });
    expect(f.calls[0]!.args).toContain('ref=refs/heads/dev');
  });

  it('reads a repo with no release, no checks and a branch GitHub lacks', async () => {
    const f = fake(ok(JSON.stringify({ data: { repository: { issues: { totalCount: 0 }, pullRequests: { totalCount: 0 }, latestRelease: null, defaultBranchRef: null, ref: null } } })));
    expect(await githubService(f.run).repoStats('o/r', null)).toEqual({ openIssues: 0, openPulls: 0, checks: 'none', latestRelease: null, discussionsEnabled: false, defaultBranch: null });
  });
});

describe('workflow runs', () => {
  const raw = (id: number, over: Record<string, unknown> = {}) => ({
    databaseId: id,
    displayTitle: `run ${id}`,
    workflowName: 'ci',
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    headBranch: 'dev',
    headSha: 'abcdef1234567890',
    event: 'push',
    createdAt: '2026-12-08T03:13:32Z',
    updatedAt: '2026-12-08T03:47:48Z',
    url: `https://github.com/o/r/actions/runs/${id}`,
    ...over,
  });

  it('lists runs for one branch or all of them, in lower case', async () => {
    const f = fake(ok(JSON.stringify([raw(47977113787), raw(2, { status: 'IN_PROGRESS', conclusion: null })])));
    const gh = githubService(f.run);
    const out = await gh.runs('o/r', 'dev');
    expect(out[0]).toMatchObject({ id: 47977113787, title: 'run 47977113787', workflow: 'ci', status: 'completed', conclusion: 'success', branch: 'dev' });
    expect(out[1]).toMatchObject({ status: 'in_progress', conclusion: '' });
    expect(f.calls[0]!.args.slice(0, 4)).toEqual(['run', 'list', '--repo', 'o/r']);
    expect(f.calls[0]!.args.slice(-2)).toEqual(['--branch', 'dev']);
    await gh.runs('o/r', null);
    expect(f.calls[1]!.args).not.toContain('--branch');
  });

  it('one run carries its jobs', async () => {
    const f = fake(ok(JSON.stringify(raw(5, { jobs: [{ name: 'test', status: 'completed', conclusion: 'failure', startedAt: 'a', completedAt: 'b', url: 'u' }] }))));
    const d = await githubService(f.run).run('o/r', 5);
    expect(d.jobs).toEqual([{ name: 'test', status: 'completed', conclusion: 'failure', startedAt: 'a', completedAt: 'b', url: 'u' }]);
    expect(f.calls[0]!.args.slice(0, 5)).toEqual(['run', 'view', '5', '--repo', 'o/r']);
  });

  it('re-runs the whole run or only what failed', async () => {
    const f = fake(ok(''));
    const gh = githubService(f.run);
    await gh.runRerun('o/r', 5, false);
    await gh.runRerun('o/r', 5, true);
    expect(f.calls.map((c) => c.args)).toEqual([
      ['run', 'rerun', '5', '--repo', 'o/r'],
      ['run', 'rerun', '5', '--repo', 'o/r', '--failed'],
    ]);
  });

  it('refuses a branch that could be read as an option, and a bad run id, without running gh', async () => {
    const f = fake(ok('[]'));
    const gh = githubService(f.run);
    expect(await code(gh.runs('o/r', '--repo=evil/x'))).toBe('gh-failed');
    expect(await code(gh.run('o/r', 0))).toBe('gh-failed');
    expect(await code(gh.runRerun('o/r', -3, false))).toBe('gh-failed');
    expect(f.calls).toEqual([]);
  });
});

describe('releases', () => {
  it('lists releases with what kind each is', async () => {
    const f = fake(ok(JSON.stringify([{ tagName: 'v1.0.0', name: 'One', isDraft: false, isPrerelease: false, isLatest: true, publishedAt: '2026-11-01T00:00:00Z' }, { tagName: 'v1.1.0-beta.1', isPrerelease: true }])));
    const out = await githubService(f.run).releases('o/r');
    expect(out).toEqual([
      { tag: 'v1.0.0', name: 'One', draft: false, prerelease: false, latest: true, publishedAt: '2026-11-01T00:00:00Z' },
      { tag: 'v1.1.0-beta.1', name: '', draft: false, prerelease: true, latest: false, publishedAt: '' },
    ]);
    expect(f.calls[0]!.args.slice(0, 4)).toEqual(['release', 'list', '--repo', 'o/r']);
  });

  it('one release carries its notes and files', async () => {
    const f = fake(ok(JSON.stringify({ tagName: 'v1.0.0', name: 'One', body: 'Notes', url: 'https://github.com/o/r/releases/tag/v1.0.0', assets: [{ name: 'setup.exe', size: 10, downloadCount: 3, url: 'https://x/setup.exe' }] })));
    const d = await githubService(f.run).release('o/r', 'v1.0.0');
    expect(d).toMatchObject({ tag: 'v1.0.0', body: 'Notes', commitsSince: null, assets: [{ name: 'setup.exe', size: 10, downloads: 3, url: 'https://x/setup.exe' }] });
    expect(f.calls[0]!.args.slice(0, 5)).toEqual(['release', 'view', 'v1.0.0', '--repo', 'o/r']);
  });

  it('refuses a tag that could be read as an option, without running gh', async () => {
    const f = fake(ok('{}'));
    const gh = githubService(f.run);
    for (const tag of ['--web', '-R', '', 'has space', 'tab\there']) expect(await code(gh.release('o/r', tag)), tag).toBe('gh-failed');
    expect(f.calls).toEqual([]);
  });
});

