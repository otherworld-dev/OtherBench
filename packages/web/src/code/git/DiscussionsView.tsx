import { useState, type JSX } from 'react';
import type { App } from '@otherbench/core/ports/store.js';
import { MarkdownBody } from '../../components/MarkdownBody.js';
import { openInBrowser } from '../../desktop/bridge.js';
import { formatAge, formatRelativeTime } from '../../lib/relativeTime.js';
import { api } from '../../state/api.js';
import { CodeErrorLine, NO_GITHUB_REPO } from '../CodeError.js';
import { stayInApp } from '../stayInApp.js';
import { startChatFromRef } from './startChatFromRef.js';
import { useFetched } from './useFetched.js';

const MUTED = 'text-xs text-[var(--text-muted)]';
const EMPTY = 'text-sm text-[var(--text-faint)]';

function when(iso: string): string {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? '' : formatRelativeTime(at);
}

/**
 * The Git tab's Discussions view (spec 2026-12-08-git-tab-design): the repo's
 * newest discussions, read through `gh api graphql`, and one discussion with
 * its replies, where a reply can be written and posted, or a chat started on
 * it. A reply is posted only by its button, and its text goes to GitHub as
 * the body of the request, never on a command line.
 */
export function DiscussionsView({ app, tick, selected, onSelect }: { app: App; tick: number; selected: number | null; onSelect: (n: number | null) => void }): JSX.Element {
  if (!app.githubRepo) return <p className="text-sm text-[var(--text-muted)]">{NO_GITHUB_REPO}</p>;
  return selected === null ? <DiscussionList app={app} tick={tick} onOpen={onSelect} /> : <DiscussionView app={app} number={selected} tick={tick} onBack={() => onSelect(null)} />;
}

function DiscussionList({ app, tick, onOpen }: { app: App; tick: number; onOpen: (n: number) => void }): JSX.Element {
  const list = useFetched(`discussions:${app.id}`, () => api.apps.discussions.list(app.id), tick);
  if (list.data === null) return list.error !== null ? <CodeErrorLine error={list.error} fallback="Couldn't load the discussions." /> : <p className={EMPTY}>Loading…</p>;
  if (!list.data.enabled) return <p className={EMPTY}>Discussions are turned off for this repository on GitHub.</p>;
  if (list.data.discussions.length === 0) return <p className={EMPTY}>No discussions yet</p>;
  return (
    <ul aria-label="Discussions" className="space-y-0.5">
      {list.data.discussions.map((d) => (
        <li key={d.number} data-discussion={d.number}>
          <button type="button" onClick={() => onOpen(d.number)} className="block w-full rounded-sm px-1.5 py-1 text-left hover:bg-[var(--bg-sunken)]">
            <span className="block text-sm [overflow-wrap:anywhere]">{d.title}</span>
            <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-[var(--text-faint)]">
              <span>{d.category}</span>
              <span>{d.comments === 1 ? '1 reply' : `${d.comments} replies`}</span>
              {d.answered !== null && <span className={d.answered ? 'text-[var(--success)]' : ''}>{d.answered ? 'answered' : 'unanswered'}</span>}
              <span>{Number.isNaN(Date.parse(d.updatedAt)) ? '' : formatAge(Date.parse(d.updatedAt))}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function DiscussionView({ app, number, tick, onBack }: { app: App; number: number; tick: number; onBack: () => void }): JSX.Element {
  const [reload, setReload] = useState(0);
  const loaded = useFetched(`discussion:${app.id}:${number}`, () => api.apps.discussions.get(app.id, number), tick + reload);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [reply, setReply] = useState('');
  const [posting, setPosting] = useState(false);
  const [replyError, setReplyError] = useState<unknown>(null);

  async function postReply(): Promise<void> {
    const text = reply.trim();
    if (text === '' || posting) return;
    setPosting(true);
    setReplyError(null);
    try {
      await api.apps.discussions.reply(app.id, number, text);
      setReply('');
      setReload((n) => n + 1);
    } catch (err) {
      console.error(`[otherbench-web] replying to discussion #${number} failed:`, err);
      setReplyError(err);
    } finally {
      setPosting(false);
    }
  }
  const back = (
    <button type="button" onClick={onBack} aria-label="Back to discussions" className="text-xs text-[var(--text-muted)] hover:text-[var(--text)]">
      <span aria-hidden="true">← Discussions</span>
    </button>
  );
  const d = loaded.data;
  if (d === null) {
    return (
      <div className="space-y-2">
        {back}
        {loaded.error !== null ? <CodeErrorLine error={loaded.error} fallback="Couldn't load the discussion." /> : <p className={EMPTY}>Loading…</p>}
      </div>
    );
  }
  async function startChat(): Promise<void> {
    if (d === null || starting) return;
    setStarting(true);
    setError(null);
    try {
      await startChatFromRef(app, { label: `Discussion #${d.number}`, title: d.title, url: d.url, body: d.body });
      onBack();
    } catch (err) {
      console.error(`[otherbench-web] failed to start a chat on discussion #${number}:`, err);
      setError(err);
    } finally {
      setStarting(false);
    }
  }
  return (
    <div data-testid="discussion-detail" className="min-w-0 space-y-3">
      <div className="flex items-center gap-2">
        {back}
        <span className="flex-1" />
        <a
          href={d.url}
          onClick={(e) => {
            e.preventDefault();
            void openInBrowser(d.url);
          }}
          className="text-xs text-[var(--accent)] hover:underline"
        >
          Open on GitHub
        </a>
      </div>
      <div>
        <h3 className="text-sm font-medium [overflow-wrap:anywhere]">{d.title}</h3>
        <p className={MUTED}>
          {d.category}
          {` · ${d.author}`}
          {when(d.createdAt) && ` · ${when(d.createdAt)}`}
          {d.answered !== null && ` · ${d.answered ? 'answered' : 'unanswered'}`}
        </p>
      </div>
      <div onClick={stayInApp} className="min-w-0 [overflow-wrap:anywhere]">
        {d.body.trim() ? <MarkdownBody text={d.body} /> : <p className={EMPTY}>No text.</p>}
      </div>
      <div>
        <button type="button" disabled={starting} onClick={() => void startChat()} className="btn btn-primary px-2.5 py-1">
          Start a chat on this
        </button>
      </div>
      {error !== null && <CodeErrorLine error={error} fallback="Couldn't start the chat." />}
      <section aria-label="Replies" className="space-y-2 border-t border-[var(--border)] pt-2">
        <h4 className="label-caps text-[var(--text-muted)]">{d.commentList.length === 1 ? '1 reply' : `${d.commentList.length} replies`}</h4>
        {d.comments > d.commentList.length && <p className={MUTED}>{`Showing the first ${d.commentList.length} of ${d.comments}.`}</p>}
        <ul className="space-y-2">
          {d.commentList.map((c, i) => (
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
          aria-label="Reply"
          placeholder="Write a reply…"
          value={reply}
          readOnly={posting}
          rows={3}
          onChange={(e) => setReply(e.target.value)}
          className="w-full resize-y rounded border border-[var(--border-strong)] bg-[var(--bg)] px-2 py-1.5 text-sm read-only:opacity-60 focus:border-[var(--accent)] focus:outline-none"
        />
        <button type="button" disabled={posting || reply.trim() === ''} onClick={() => void postReply()} className="btn px-2.5 py-1">
          {posting ? 'Posting…' : 'Reply'}
        </button>
        {replyError !== null && <CodeErrorLine error={replyError} fallback="Couldn't post the reply." testId="discussion-reply-error" />}
      </section>
    </div>
  );
}
