import { useEffect, useRef, useState, type JSX } from 'react';
import type { App, Chat } from '@otherbench/core/ports/store.js';
import { api } from '../state/api.js';
import { useFeatures } from '../state/features.js';
import { machineName } from '../state/machines.js';
import { useOtherBenchStore } from '../state/store.js';
import { CodeErrorLine } from './CodeError.js';
import { GitPanel } from './GitPanel.js';
import { IssuesTab } from './IssuesTab.js';
import { BranchesView } from './git/BranchesView.js';
import { ChecksView } from './git/ChecksView.js';
import { CommitsView } from './git/CommitsView.js';
import { DiscussionsView } from './git/DiscussionsView.js';
import { GitActions } from './git/GitActions.js';
import { GiteaItemsView } from './git/GiteaViews.js';
import { gitViewOf, useGitTab, type GitView } from './git/gitTabState.js';
import { PullsView } from './git/PullsView.js';
import { ReleasesView } from './git/ReleasesView.js';
import { RepoHeader } from './git/RepoHeader.js';
import { RepoSetupCard } from './git/RepoSetupCard.js';
import { RepoStats } from './git/RepoStats.js';
import { useFetched } from './git/useFetched.js';
import { useCodeRefresh } from './useCodeRefresh.js';

const EMPTY = 'text-sm text-[var(--text-faint)]';

export interface GitTabProps {
  app: App;
  /** Who owns the view state: the focused chat when it is this app's, else the app home. */
  owner: string;
  /** The focused chat, when it is this app's. */
  chat: Chat | null;
  /** Something asked for the Issues tab (the Overview, a saved tab): show the Issues view. Called back once it has. */
  showIssues?: boolean;
  onShownIssues?: () => void;
}

/**
 * The Code panel's Git tab (spec 2026-12-08-git-tab-design): the app's repo in
 * one place. From the top: its remotes and where the branch stands on each,
 * repo stats, a row of view headings (Changes, Commits, Issues, PRs,
 * Discussions), the view, and an action bar fixed at the foot.
 *
 * The local parts (changes, commits, the weekly bars) come from this
 * machine's copy and work for any remote. Issues, pull requests, discussions
 * and their counts come from GitHub and are left out for an app with no
 * GitHub repo or while GitHub is off. On a machine without the app's folder
 * the local views show the set-up card ("Clone here") and the GitHub ones
 * still load.
 *
 * It refreshes with the rest of Code mode (`useCodeRefresh`: window focus, a
 * finished turn in one of the app's chats) and after each of its own actions.
 * Nothing here fetches from a remote by itself: the counts against each
 * remote are as fresh as the last Fetch, and the header says when that was.
 */
export function GitTab({ app, owner, chat, showIssues = false, onShownIssues }: GitTabProps): JSX.Element {
  const githubOn = useFeatures((s) => s.github);
  const machines = useOtherBenchStore((s) => s.machines);
  const upsertApp = useOtherBenchStore((s) => s.upsertApp);
  const setIssueView = useOtherBenchStore((s) => s.setIssueView);
  const where = useGitTab((s) => gitViewOf(s.views, owner));
  const setWhere = useGitTab((s) => s.setView);
  const [tick, setTick] = useState(0);
  const refresh = (): void => setTick((n) => n + 1);
  useCodeRefresh(app.id, refresh);

  // An "open the Issues tab" from elsewhere lands on this tab's Issues view.
  useEffect(() => {
    if (!showIssues) return;
    setWhere(owner, { view: 'issues' });
    onShownIssues?.();
  }, [showIssues, owner, setWhere, onShownIssues]);

  const repo = useFetched(`repo:${app.id}`, () => api.apps.repo.get(app.id), tick);
  const folder = repo.data?.folder ?? null;
  const repoHere = folder?.state === 'repo';
  const status = useFetched(repoHere ? `status:${app.id}` : null, () => api.apps.git.status(app.id), tick);
  const remotes = useFetched(repoHere ? `remotes:${app.id}` : null, () => api.apps.git.remotes(app.id), tick);
  const stats = useFetched(repoHere ? `stats:${app.id}` : null, () => api.apps.git.stats(app.id), tick);
  const github = githubOn && app.githubRepo !== null;
  const gh = useFetched(github ? `gh:${app.id}:${app.githubRepo ?? ''}` : null, () => api.apps.githubStats(app.id), tick);
  // An app with no GitHub repo may have its repo on a Gitea server instead: its issues and pull requests then come
  // from there. GitHub wins for an app that has both, since that is where its issues are kept.
  const [giteaTick, setGiteaTick] = useState(0);
  // Keyed by the app's last change too, so an edit to its remotes (here or arriving by sync) is read at once.
  const giteaInfo = useFetched(app.githubRepo === null ? `gitea:${app.id}:${app.updatedAt}` : null, () => api.apps.gitea.info(app.id), tick + giteaTick);
  const gitea = app.githubRepo === null ? giteaInfo.data : null;

  // An app made before the Git tab has no remotes stored: the first time its repo is seen here, they are read from
  // the folder, once. The server leaves an app that already has some alone.
  const recorded = useRef(new Set<string>());
  useEffect(() => {
    const data = repo.data;
    if (!data || data.folder.state !== 'repo' || data.remotes.length > 0 || data.folder.remotes.length === 0 || recorded.current.has(app.id)) return;
    recorded.current.add(app.id);
    api.apps.repo.record(app.id, { onlyIfNone: true }).then(
      (r) => {
        upsertApp(r.app);
        setTick((n) => n + 1);
      },
      (err: unknown) => console.error(`[otherbench-web] could not record the remotes of app ${app.id}:`, err)
    );
  }, [repo.data, app.id, upsertApp]);

  const elsewhere = chat !== null && machines !== null && chat.runsOn !== machines.self.id;
  // Until this window knows which machine it is, it can't tell that the chat runs here, so nothing may change git yet.
  const readOnly = machines === null || elsewhere;

  const views: { id: GitView; label: string; count: number | null }[] = [
    { id: 'changes', label: 'Changes', count: status.data ? status.data.files.length : null },
    { id: 'commits', label: 'Commits', count: null },
    { id: 'branches', label: 'Branches', count: stats.data ? stats.data.branches : null },
  ];
  if (gitea) {
    views.push({ id: 'issues', label: 'Issues', count: null });
    views.push({ id: 'pulls', label: 'PRs', count: null });
  } else if (githubOn) {
    views.push({ id: 'issues', label: 'Issues', count: gh.data ? gh.data.openIssues : null });
    views.push({ id: 'pulls', label: 'PRs', count: gh.data ? gh.data.openPulls : null });
    if (github) views.push({ id: 'checks', label: 'Checks', count: null });
    if (github) views.push({ id: 'releases', label: 'Releases', count: null });
    // Left out once GitHub has said the repo has discussions turned off.
    if (github && gh.data?.discussionsEnabled !== false) views.push({ id: 'discussions', label: 'Discussions', count: null });
  }
  const view: GitView = views.some((v) => v.id === where.view) ? where.view : 'changes';

  /** What a local view shows when the folder isn't a repo here: why, with the set-up card above doing the offering. */
  const noRepo = (): JSX.Element => {
    if (repo.data === null) return repo.error !== null ? <CodeErrorLine error={repo.error} fallback="Couldn't read this app's repository." /> : <p className={EMPTY}>Loading…</p>;
    if (folder?.state === 'none') return <p className={EMPTY}>This app has no folder.</p>;
    return <p className={EMPTY}>Nothing to show until this app&apos;s repository is on this machine.</p>;
  };

  let body: JSX.Element;
  if (view === 'changes') {
    body = !repoHere ? (
      noRepo()
    ) : status.data === null ? (
      status.error !== null ? (
        <CodeErrorLine error={status.error} fallback="Couldn't read the git status." />
      ) : (
        <p className={EMPTY}>Loading…</p>
      )
    ) : (
      <GitPanel app={app} status={status.data} readOnly={readOnly} onChanged={refresh} onClose={() => {}} embedded />
    );
  } else if (view === 'commits') {
    body = !repoHere ? noRepo() : <CommitsView app={app} tick={tick} selected={where.commit} onSelect={(sha) => setWhere(owner, { commit: sha })} />;
  } else if (view === 'branches') {
    body = !repoHere ? noRepo() : <BranchesView app={app} tick={tick} readOnly={readOnly} onChanged={refresh} />;
  } else if (gitea && (view === 'issues' || view === 'pulls')) {
    const isIssues = view === 'issues';
    body = (
      <GiteaItemsView
        key={view}
        app={app}
        info={gitea}
        kind={view}
        tick={tick}
        selected={isIssues ? where.issue : where.pull}
        onSelect={(n) => setWhere(owner, isIssues ? { issue: n } : { pull: n })}
        onChanged={() => setGiteaTick((n) => n + 1)}
      />
    );
  } else if (view === 'issues') {
    body = <IssuesTab key={owner} app={app} owner={owner} />;
  } else if (view === 'pulls') {
    body = <PullsView app={app} tick={tick} selected={where.pull} onSelect={(n) => setWhere(owner, { pull: n })} onChanged={refresh} />;
  } else if (view === 'releases') {
    body = <ReleasesView app={app} tick={tick} selected={where.release} onSelect={(release) => setWhere(owner, { release })} />;
  } else if (view === 'checks') {
    body = <ChecksView app={app} tick={tick} branch={repoHere ? (status.data?.branch ?? null) : null} selected={where.run} onSelect={(run) => setWhere(owner, { run })} />;
  } else {
    body = <DiscussionsView app={app} tick={tick} selected={where.discussion} onSelect={(n) => setWhere(owner, { discussion: n })} />;
  }

  return (
    <div data-testid="git-tab" className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        <RepoHeader app={app} view={repoHere ? remotes.data : null} stored={repo.data?.remotes ?? []} />
        {elsewhere && chat && <p data-testid="git-tab-elsewhere" className="text-xs text-[var(--text-muted)]">{`Runs on ${machineName(machines, chat.runsOn)}: this shows this machine's copy.`}</p>}
        {repo.data && <RepoSetupCard app={app} repo={repo.data} onChanged={refresh} />}
        <RepoStats local={repoHere ? stats.data : null} github={gh.data} />
        {gh.error !== null && github && <CodeErrorLine error={gh.error} fallback="Couldn't read GitHub's numbers." />}

        {/* Plain headings, the selected one underlined; they wrap rather than scroll, so there is never a scroll bar. */}
        <div role="tablist" aria-label="Git views" className="flex flex-wrap gap-x-3 border-b border-[var(--border)]">
          {views.map((v) => (
            <button
              key={v.id}
              type="button"
              role="tab"
              data-testid={`git-view-${v.id}`}
              aria-selected={view === v.id}
              onClick={() => setWhere(owner, { view: v.id })}
              className={`-mb-px border-b-2 px-0.5 pb-1 pt-0.5 text-xs ${view === v.id ? 'border-[var(--accent)] font-semibold text-[var(--text)]' : 'border-transparent text-[var(--text-muted)] hover:text-[var(--text)]'}`}
            >
              {v.label}
              {v.count !== null && <span className="ml-1 tabular-nums text-[var(--text-faint)]">{v.count}</span>}
            </button>
          ))}
        </div>

        <div role="tabpanel" aria-label={views.find((v) => v.id === view)?.label ?? 'Changes'} className="min-w-0">
          {body}
        </div>
      </div>
      <GitActions
        app={app}
        view={view}
        repoHere={repoHere}
        readOnly={readOnly}
        github={github}
        gitea={gitea !== null && gitea !== undefined}
        status={status.data}
        remotes={remotes.data}
        defaultBase={gh.data?.defaultBranch ?? null}
        onDone={refresh}
        onIssueCreated={(n) => {
          setIssueView(owner, { state: 'open', selected: n });
          setWhere(owner, { view: 'issues' });
        }}
        onPullCreated={(n) => setWhere(owner, { view: 'pulls', pull: n })}
      />
    </div>
  );
}
