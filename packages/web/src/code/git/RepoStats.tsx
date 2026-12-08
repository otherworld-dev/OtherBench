import type { JSX, ReactNode } from 'react';
import type { ChecksState, GitLocalStats } from '@otherbench/core/types/code.js';
import { formatRelativeTime } from '../../lib/relativeTime.js';
import type { GithubStatsView } from '../../state/api.js';

const CHECKS: Record<ChecksState, { text: string; className: string }> = {
  passing: { text: 'passing', className: 'text-[var(--success)]' },
  failing: { text: 'failing', className: 'text-[var(--danger)]' },
  pending: { text: 'running', className: 'text-[var(--warn)]' },
  none: { text: 'none', className: 'text-[var(--text-faint)]' },
};

export function checksLabel(state: ChecksState): { text: string; className: string } {
  return CHECKS[state];
}

function Tile({ value, label, testId }: { value: string; label: string; testId: string }): JSX.Element {
  return (
    <div data-testid={testId} className="rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1.5">
      <div className="text-base font-semibold leading-tight tabular-nums">{value}</div>
      <div className="text-[0.7rem] text-[var(--text-muted)]">{label}</div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <>
      <dt className="text-[var(--text-muted)]">{label}</dt>
      <dd className="text-right">{children}</dd>
    </>
  );
}

/**
 * The Git tab's stats (spec 2026-12-08-git-tab-design). `local` comes from the
 * folder's own repo, so it works for any remote; `github` only for an app with
 * a GitHub repo while GitHub is on. A number that isn't known is left out, never
 * shown as zero: no tile for pull requests on a Gitea-only app.
 */
export function RepoStats({ local, github }: { local: GitLocalStats | null; github: GithubStatsView | null }): JSX.Element | null {
  if (local === null && github === null) return null;
  const peak = local ? Math.max(1, ...local.weekly) : 1;
  const release = github?.latestRelease ?? null;
  return (
    <section aria-label="Repository stats" data-testid="git-stats" className="space-y-2">
      <div className="grid grid-cols-3 gap-2">
        {local && <Tile testId="stat-commits" value={String(local.commits30d)} label="commits, 30 days" />}
        {github && <Tile testId="stat-pulls" value={String(github.openPulls)} label={github.openPulls === 1 ? 'open PR' : 'open PRs'} />}
        {github && <Tile testId="stat-issues" value={String(github.openIssues)} label={github.openIssues === 1 ? 'open issue' : 'open issues'} />}
      </div>
      {local && (
        <div>
          <div role="img" aria-label={`Commits per week over the last ${local.weekly.length} weeks: ${local.weekly.join(', ')}`} className="flex h-9 items-end gap-[3px]">
            {local.weekly.map((n, i) => (
              <span
                key={i}
                title={`${n} ${n === 1 ? 'commit' : 'commits'}`}
                className="min-h-[2px] flex-1 rounded-t-sm bg-[var(--accent)]"
                style={{ height: `${Math.round((n / peak) * 100)}%`, opacity: n === 0 ? 0.25 : 1 }}
              />
            ))}
          </div>
          <div className="mt-0.5 flex justify-between text-[0.65rem] text-[var(--text-faint)]">
            <span>{`${local.weekly.length} weeks ago`}</span>
            <span>commits per week</span>
            <span>this week</span>
          </div>
        </div>
      )}
      <dl className="grid grid-cols-[1fr_auto] gap-x-2 gap-y-0.5 text-xs">
        {local && <Row label="Last commit">{local.lastCommitAt === null ? 'none yet' : formatRelativeTime(local.lastCommitAt * 1000)}</Row>}
        {github && (
          <Row label="Checks on this branch">
            <span data-testid="stat-checks" className={CHECKS[github.checks].className}>
              {CHECKS[github.checks].text}
            </span>
          </Row>
        )}
        {release && (
          <Row label="Latest release">
            {release.tag}
            {github?.commitsSinceRelease !== null && github?.commitsSinceRelease !== undefined && `, ${github.commitsSinceRelease} ${github.commitsSinceRelease === 1 ? 'commit' : 'commits'} since`}
          </Row>
        )}
        {local && !release && local.latestTag && <Row label="Latest tag">{`${local.latestTag.name}, ${local.latestTag.commitsSince} ${local.latestTag.commitsSince === 1 ? 'commit' : 'commits'} since`}</Row>}
        {local && (
          <Row label="Branches">
            {local.branches}
            {local.unmerged !== null && local.unmerged > 0 && ` (${local.unmerged} not merged)`}
          </Row>
        )}
        {local?.lines30d && (
          <Row label="Lines, 30 days">
            <span className="text-[var(--diff-add-text)]">{`+${local.lines30d.added.toLocaleString()}`}</span> <span className="text-[var(--diff-del-text)]">{`−${local.lines30d.removed.toLocaleString()}`}</span>
          </Row>
        )}
      </dl>
    </section>
  );
}
