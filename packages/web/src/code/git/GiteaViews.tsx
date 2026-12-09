import { useState, type JSX } from 'react';
import type { App } from '@otherbench/core/ports/store.js';
import type { AppGiteaInfo, IssueDetail, IssueSummary, PullDetail, PullSummary } from '@otherbench/core/types/code.js';
import { MarkdownBody } from '../../components/MarkdownBody.js';
import { openInBrowser } from '../../desktop/bridge.js';
import { formatAge, formatRelativeTime } from '../../lib/relativeTime.js';
import { api } from '../../state/api.js';
import { CodeErrorLine } from '../CodeError.js';
import { stayInApp } from '../stayInApp.js';
import { startChatFromRef } from './startChatFromRef.js';
import { useFetched } from './useFetched.js';

const MUTED = 'text-xs text-[var(--text-muted)]';
const EMPTY = 'text-sm text-[var(--text-faint)]';

function age(iso: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? '' : formatAge(at);
}
function when(iso: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? '' : formatRelativeTime(at);
}

/**
 * Asks for an access token for the app's Gitea host, or says which account
 * the saved one belongs to with a way to remove it. The token is typed here
 * once, sent to this machine's server, checked with the Gitea server, and
 * kept encrypted on this machine; it is never shown again and is only ever
 * sent to that one host.
 */
export function GiteaTokenCard({ app, info, onChanged }: { app: App; info: AppGiteaInfo; onChanged: () => void }): JSX.Element {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function run(action: () => Promise<unknown>): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      setToken('');
      onChanged();
    } catch (err) {
      // Never the token: only that it failed, and the server's own line for why.
      console.error(`[otherbench-web] changing the Gitea token for app ${app.id} failed.`);
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  if (info.hasToken) {
    return (
      <div data-testid="gitea-signed-in" className="flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{`${info.host} · ${info.owner}/${info.repo}${info.login ? ` · as ${info.login}` : ''}`}</span>
        <button type="button" className="btn shrink-0 px-2 py-0.5 text-xs" disabled={busy} onClick={() => void run(() => api.apps.gitea.removeToken(app.id))}>
          Remove token
        </button>
        {error !== null && <CodeErrorLine error={error} fallback="Couldn't remove the token." />}
      </div>
    );
  }
  return (
    <section aria-label="Gitea access token" data-testid="gitea-token" className="space-y-2 rounded border border-[var(--border)] bg-[var(--bg)] p-3">
      <p className="text-sm">{`This app's repository is on ${info.host}.`}</p>
      <p className={MUTED}>
        {`To see its issues and pull requests here, save an access token for that server. Make one in your account's settings there, under Applications, with read access to issues and repositories (and write access to issues, to comment). It is kept encrypted on this machine and only ever sent to ${info.host}.`}
      </p>
      <div className="flex items-center gap-2">
        <input
          type="password"
          aria-label={`Access token for ${info.host}`}
          placeholder="Access token"
          autoComplete="off"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          className="min-w-0 flex-1 rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-0.5 font-mono text-xs"
        />
        <button type="button" className="btn btn-primary shrink-0 px-2.5 py-0.5 text-xs" disabled={busy || token.trim() === ''} onClick={() => void run(() => api.apps.gitea.saveToken(app.id, info.host, token.trim()))}>
          {busy ? 'Checking…' : 'Save token'}
        </button>
      </div>
      {error !== null && <CodeErrorLine error={error} fallback="Couldn't save the token." testId="gitea-token-error" />}
    </section>
  );
}

type Kind = 'issues' | 'pulls';
const WORDS: Record<Kind, { many: string; one: string; back: string }> = {
  issues: { many: 'issues', one: 'issue', back: 'Issues' },
  pulls: { many: 'pull requests', one: 'pull request', back: 'Pull requests' },
};

/**
 * The Issues or Pull requests view for an app on a Gitea server: the list,
 * open or closed, and one item with its conversation, where a comment can be
 * posted, a chat started on it, or the item opened on the server. Read through
 * this machine's own server with the token saved for the host; without one
 * the token card is shown instead and nothing is asked of the Gitea server.
 */
export function GiteaItemsView({
  app,
  info,
  kind,
  tick,
  selected,
  onSelect,
  onChanged,
}: {
  app: App;
  info: AppGiteaInfo;
  kind: Kind;
  tick: number;
  selected: number | null;
  onSelect: (n: number | null) => void;
  /** After the token is saved or removed: read the app's Gitea state again. */
  onChanged: () => void;
}): JSX.Element {
  if (!info.hasToken) return <GiteaTokenCard app={app} info={info} onChanged={onChanged} />;
  return (
    <div className="space-y-2">
      <GiteaTokenCard app={app} info={info} onChanged={onChanged} />
      {selected === null ? <ItemList app={app} kind={kind} tick={tick} onOpen={onSelect} /> : <ItemView app={app} kind={kind} number={selected} tick={tick} onBack={() => onSelect(null)} />}
    </div>
  );
}

function ItemList({ app, kind, tick, onOpen }: { app: App; kind: Kind; tick: number; onOpen: (n: number) => void }): JSX.Element {
  const [state, setState] = useState<'open' | 'closed'>('open');
  const list = useFetched<{ repo: string; items: (IssueSummary | PullSummary)[] }>(
    `gitea:${kind}:${app.id}:${state}`,
    async () => {
      if (kind === 'issues') {
        const r = await api.apps.gitea.issues(app.id, state);
        return { repo: r.repo, items: r.issues };
      }
      const r = await api.apps.gitea.pulls(app.id, state);
      return { repo: r.repo, items: r.pulls };
    },
    tick
  );
  const words = WORDS[kind];
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <p className={`min-w-0 flex-1 truncate ${MUTED}`}>{list.data ? `${list.data.items.length} ${state}` : ''}</p>
        <div role="group" aria-label={`${words.back} state`} className="flex shrink-0 rounded border border-[var(--border)] text-xs">
          {(['open', 'closed'] as const).map((s) => (
            <button key={s} type="button" aria-pressed={state === s} onClick={() => setState(s)} className={`px-2 py-0.5 ${state === s ? 'bg-[var(--bg-sunken)] text-[var(--text)]' : 'text-[var(--text-muted)] hover:text-[var(--text)]'}`}>
              {s === 'open' ? 'Open' : 'Closed'}
            </button>
          ))}
        </div>
      </div>
      {list.error !== null && <CodeErrorLine error={list.error} fallback={`Couldn't load the ${words.many}.`} testId="gitea-list-error" />}
      {list.data === null ? (
        list.error === null && <p className={EMPTY}>Loading…</p>
      ) : list.data.items.length === 0 ? (
        <p className={EMPTY}>{`No ${state} ${words.many}`}</p>
      ) : (
        <ul aria-label={words.back} className="space-y-0.5">
          {list.data.items.map((item) => (
            <li key={item.number}>
              <button type="button" data-testid={`gitea-row-${item.number}`} onClick={() => onOpen(item.number)} className="flex w-full items-start gap-2 rounded-sm px-1.5 py-1 text-left text-sm hover:bg-[var(--bg-sunken)]">
                <span className="shrink-0 tabular-nums text-[var(--text-faint)]">#{item.number}</span>
                <span className="min-w-0 flex-1">
                  <span className="block [overflow-wrap:anywhere]">{item.title}</span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-[var(--text-faint)]">
                    {'branch' in item && (
                      <span className="font-mono">
                        <bdi>{item.branch}</bdi> → <bdi>{item.base}</bdi>
                      </span>
                    )}
                    {'draft' in item && item.draft && <span>draft</span>}
                    {'state' in item && item.state === 'merged' && <span>merged</span>}
                    {item.comments > 0 && <span>{item.comments === 1 ? '1 comment' : `${item.comments} comments`}</span>}
                    <span>{age(item.createdAt)}</span>
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ItemView({ app, kind, number, tick, onBack }: { app: App; kind: Kind; number: number; tick: number; onBack: () => void }): JSX.Element {
  const [reload, setReload] = useState(0);
  const loaded = useFetched<IssueDetail | PullDetail>(`gitea:${kind}:${app.id}:${number}`, () => (kind === 'issues' ? api.apps.gitea.issue(app.id, number) : api.apps.gitea.pull(app.id, number)), tick + reload);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ error: unknown; fallback: string } | null>(null);
  const words = WORDS[kind];

  const back = (
    <button type="button" onClick={onBack} aria-label={`Back to ${words.many}`} className="text-xs text-[var(--text-muted)] hover:text-[var(--text)]">
      <span aria-hidden="true">{`← ${words.back}`}</span>
    </button>
  );
  const item = loaded.data;
  if (item === null) {
    return (
      <div className="space-y-2">
        {back}
        {loaded.error !== null ? <CodeErrorLine error={loaded.error} fallback={`Couldn't load the ${words.one}.`} /> : <p className={EMPTY}>Loading…</p>}
      </div>
    );
  }

  async function post(): Promise<void> {
    const body = comment.trim();
    if (body === '' || busy !== null) return;
    setBusy('comment');
    setError(null);
    try {
      await api.apps.gitea.comment(app.id, number, body);
      setComment('');
      setReload((n) => n + 1);
    } catch (err) {
      console.error(`[otherbench-web] commenting on Gitea ${words.one} #${number} failed:`, err);
      setError({ error: err, fallback: "Couldn't post the comment." });
    } finally {
      setBusy(null);
    }
  }
  async function startChat(): Promise<void> {
    if (item === null || busy !== null) return;
    setBusy('chat');
    setError(null);
    try {
      await startChatFromRef(app, { label: `#${item.number}`, title: item.title, url: item.url, body: item.body, ...('branch' in item ? { branch: item.branch } : {}) });
      onBack();
    } catch (err) {
      console.error(`[otherbench-web] failed to start a chat on Gitea ${words.one} #${number}:`, err);
      setError({ error: err, fallback: "Couldn't start the chat." });
    } finally {
      setBusy(null);
    }
  }

  const stateWord = item.state === 'merged' ? 'Merged' : item.state === 'open' ? 'Open' : 'Closed';
  return (
    <div data-testid="gitea-detail" className="min-w-0 space-y-3">
      <div className="flex items-center gap-2">
        {back}
        <span className="flex-1" />
        {item.url !== '' && (
          <a
            href={item.url}
            onClick={(e) => {
              e.preventDefault();
              void openInBrowser(item.url);
            }}
            className="text-xs text-[var(--accent)] hover:underline"
          >
            Open in the browser
          </a>
        )}
      </div>
      <div>
        <h3 className="text-sm font-medium [overflow-wrap:anywhere]">{`#${item.number} ${item.title}`}</h3>
        <p className={MUTED}>
          {stateWord}
          {` · ${item.author}`}
          {when(item.createdAt) && ` · ${when(item.createdAt)}`}
        </p>
        {'branch' in item && (
          <p className={`font-mono ${MUTED}`}>
            <bdi>{item.branch}</bdi> → <bdi>{item.base}</bdi>
          </p>
        )}
        {'mergeable' in item && item.mergeable === 'conflicting' && item.state === 'open' && <p className="mt-0.5 text-xs text-[var(--danger)]">This branch has conflicts with the base branch.</p>}
      </div>
      <div onClick={stayInApp} className="min-w-0 [overflow-wrap:anywhere]">
        {item.body.trim() ? <MarkdownBody text={item.body} /> : <p className={EMPTY}>No description provided.</p>}
      </div>
      <div>
        <button type="button" disabled={busy !== null} onClick={() => void startChat()} className="btn btn-primary px-2.5 py-1">
          Start a chat on this
        </button>
      </div>
      {error !== null && <CodeErrorLine error={error.error} fallback={error.fallback} />}
      <section aria-label="Comments" className="space-y-2 border-t border-[var(--border)] pt-2">
        <h4 className="label-caps text-[var(--text-muted)]">{item.commentList.length === 1 ? '1 comment' : `${item.commentList.length} comments`}</h4>
        <ul className="space-y-2">
          {item.commentList.map((c, i) => (
            <li key={i} className="rounded-sm border border-[var(--border)] p-2">
              <p className={`mb-1 ${MUTED}`}>
                {c.author}
                {when(c.createdAt) && ` · ${when(c.createdAt)}`}
              </p>
              <div onClick={stayInApp} className="min-w-0 [overflow-wrap:anywhere]">
                <MarkdownBody text={c.body} />
              </div>
            </li>
          ))}
        </ul>
        <textarea
          aria-label="Comment"
          placeholder="Leave a comment…"
          value={comment}
          readOnly={busy === 'comment'}
          rows={3}
          onChange={(e) => setComment(e.target.value)}
          className="w-full resize-y rounded border border-[var(--border-strong)] bg-[var(--bg)] px-2 py-1.5 text-sm read-only:opacity-60 focus:border-[var(--accent)] focus:outline-none"
        />
        <button type="button" disabled={busy !== null || comment.trim() === ''} onClick={() => void post()} className="btn px-2.5 py-1">
          Comment
        </button>
      </section>
    </div>
  );
}
