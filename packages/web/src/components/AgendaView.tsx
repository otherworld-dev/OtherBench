import { useEffect, useMemo, useState, type JSX } from 'react';
import { chatAgendaOf, chatOriginOf, type Agenda, type AgendaItem, type AgendaState } from '@otherbench/core/domain/chat-agenda-tool.js';
import { activePath, extendToTip } from '@otherbench/core/domain/tree.js';
import type { CanonMessage } from '@otherbench/core/types/messages.js';
import { api } from '../state/api.js';
import { useNow } from '../lib/useNow.js';
import { useChatMessages } from '../state/chatMessages.js';
import { openChatFromClick } from '../state/openChatFromClick.js';
import { useOtherBenchStore } from '../state/store.js';

// The chat agenda (spec 2026-12-07-chat-agenda-design): the topic and action points `set_chat_agenda` last wrote on
// the shown branch. One component for both places it is shown: Code mode's Agenda tab and the Inspector's section.

const MARK: Record<AgendaState, string> = { done: '✓', now: '▸', todo: '·', away: '↗' };
const WORD: Record<AgendaState, string> = { done: 'Done', now: 'Now', todo: 'To do', away: 'Handed to another chat' };

/** How many hops of fresh-chat handovers are followed back for an agenda the chat hasn't written yet. */
const HANDOVER_HOPS = 5;

/** The path to the chat's head and on to its tip (a reply still streaming), or empty when it can't be drawn yet. */
function shownPath(messages: CanonMessage[], headId: string | null): CanonMessage[] {
  if (headId === null) return [];
  try {
    const path = activePath(messages, headId);
    const tail = path.at(-1);
    return tail ? [...path, ...extendToTip(messages, tail.id)] : path;
  } catch {
    return [];
  }
}

/** "4 min ago", rounded down; "just now" under a minute. */
function ago(at: number, now: number): string {
  const mins = Math.floor((now - at) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}

function ChatLink({ chatId, title, truncate = false }: { chatId: string; title: string; truncate?: boolean }): JSX.Element {
  return (
    <button
      type="button"
      onClick={(e) => openChatFromClick(chatId, e)}
      title={truncate ? title : undefined}
      className={`text-[var(--accent)] underline-offset-2 hover:underline ${truncate ? 'block max-w-full truncate text-left' : ''}`}
    >
      {title}
    </button>
  );
}

function Item({ item }: { item: AgendaItem }): JSX.Element {
  const title = useOtherBenchStore((s) => (item.chatId ? (s.chats.find((c) => c.id === item.chatId)?.title ?? null) : null));
  const tone =
    item.state === 'done'
      ? 'text-[var(--text-faint)] line-through'
      : item.state === 'now'
        ? 'border-l-[3px] border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_16%,transparent)] font-semibold'
        : item.state === 'away'
          ? 'text-[var(--text-muted)]'
          : '';
  return (
    <li data-state={item.state} aria-current={item.state === 'now' ? 'step' : undefined} className={`flex items-start gap-2 rounded px-1.5 py-1 ${tone}`}>
      <span aria-hidden="true" className={`w-3.5 shrink-0 text-center ${item.state === 'now' ? 'text-[var(--accent)]' : 'text-[var(--text-faint)]'}`}>
        {MARK[item.state]}
      </span>
      <span className="sr-only">{WORD[item.state]}: </span>
      {/* The link to the chat that took the item sits on its own line under the text, cut short: a chat title can be
          long, and beside the text it took the whole row and left the text squeezed to nothing underneath it. */}
      <span className="min-w-0 flex-1 break-words">
        {item.text}
        {item.state === 'away' && item.chatId && (
          <span data-testid="chat-agenda-away-link" className="mt-0.5 block text-xs">
            <ChatLink chatId={item.chatId} title={title ?? 'open chat'} truncate />
          </span>
        )}
      </span>
    </li>
  );
}

function AgendaList({ agenda, at, carriedFrom }: { agenda: Agenda; at: number | null; carriedFrom?: { chatId: string; title: string } }): JSX.Element {
  const done = agenda.items.filter((i) => i.state === 'done').length;
  const now = useNow(60_000);
  return (
    <div data-testid="chat-agenda" className="space-y-2 text-sm">
      <p data-testid="chat-agenda-topic" className="rounded bg-[var(--bg-sunken)] px-2.5 py-2">
        {agenda.topic}
      </p>
      {agenda.items.length > 0 && (
        <>
          <div className="text-xs text-[var(--text-faint)]">
            {done} of {agenda.items.length} done
          </div>
          <ol aria-label="Agenda" className="space-y-0.5">
            {agenda.items.map((item, i) => (
              <Item key={i} item={item} />
            ))}
          </ol>
        </>
      )}
      <div className="text-xs text-[var(--text-faint)]">
        {carriedFrom ? (
          <>
            Carried over from <ChatLink chatId={carriedFrom.chatId} title={carriedFrom.title} />; this chat's agent takes it on from its next update.
          </>
        ) : at !== null ? (
          `Updated by the agent ${ago(at, now)}`
        ) : null}
      </div>
    </div>
  );
}

/**
 * The agenda a fresh-chat handover chat carries on from: the newest one in the chain of chats it was handed over
 * from, read once from the server (the old chat's messages are usually not loaded in this window).
 */
function useCarriedAgenda(fromChatId: string | null): { agenda: Agenda; chatId: string; title: string } | null {
  const [found, setFound] = useState<{ for: string; agenda: { agenda: Agenda; chatId: string; title: string } | null } | null>(null);
  useEffect(() => {
    if (fromChatId === null) return;
    let cancelled = false;
    void (async () => {
      let chatId: string | null = fromChatId;
      let title = '';
      for (let hop = 0; chatId !== null && hop < HANDOVER_HOPS; hop++) {
        const { messages, headMessageId } = await api.chats.messages(chatId);
        const path = shownPath(messages, headMessageId);
        const own = chatAgendaOf(path);
        const state = useOtherBenchStore.getState();
        title = state.chats.find((c) => c.id === chatId)?.title ?? title;
        if (own) return { agenda: own.agenda, chatId, title: title || 'the earlier chat' };
        const origin = chatOriginOf(path);
        if (origin?.kind !== 'handover') return null;
        title = origin.title;
        chatId = origin.chatId;
      }
      return null;
    })()
      .then((agenda) => {
        if (!cancelled) setFound({ for: fromChatId, agenda });
      })
      .catch((err: unknown) => {
        console.error(`[otherbench-web] could not read the agenda of chat ${fromChatId}:`, err);
        if (!cancelled) setFound({ for: fromChatId, agenda: null });
      });
    return () => {
      cancelled = true;
    };
  }, [fromChatId]);
  return found !== null && found.for === fromChatId ? found.agenda : null;
}

/** The chat's agenda, the note for a chat another chat's agent made, or why there is nothing to show. */
export function AgendaView({ chatId }: { chatId: string | null }): JSX.Element {
  const messages = useChatMessages(chatId);
  const headId = useOtherBenchStore((s) => (chatId === null ? null : (s.chats.find((c) => c.id === chatId)?.headMessageId ?? null)));
  const path = useMemo(() => shownPath(messages, headId), [messages, headId]);
  const own = useMemo(() => chatAgendaOf(path), [path]);
  const origin = useMemo(() => chatOriginOf(path), [path]);
  const carried = useCarriedAgenda(own === null && origin?.kind === 'handover' ? origin.chatId : null);

  if (chatId === null) return <Empty>Open a chat to see its agenda.</Empty>;
  if (origin?.kind === 'sent') {
    return (
      <div data-testid="chat-agenda-origin" className="rounded border border-dashed border-[var(--border)] px-2.5 py-2 text-sm text-[var(--text-muted)]">
        Started from <ChatLink chatId={origin.chatId} title={origin.title} />
        {origin.task !== '' ? <> to do: &ldquo;{origin.task}&rdquo;</> : null}. Its plan lives there.
      </div>
    );
  }
  if (own) return <AgendaList agenda={own.agenda} at={own.at} />;
  if (carried) return <AgendaList agenda={carried.agenda} at={null} carriedFrom={{ chatId: carried.chatId, title: carried.title }} />;
  return <Empty>No agenda yet. The agent writes one once a plan is agreed.</Empty>;
}

function Empty({ children }: { children: string }): JSX.Element {
  return (
    <p data-testid="chat-agenda-empty" className="text-sm text-[var(--text-muted)]">
      {children}
    </p>
  );
}
