import { useEffect, useLayoutEffect, useRef, useState, type JSX, type ReactNode, type RefObject } from 'react';
import type { App, Chat } from '@otherbench/core/ports/store.js';
import { IncognitoIcon } from '../../components/icons.js';
import { PHONE_BREAKPOINT } from '../../lib/useMediaQuery.js';
import { APP_INCOGNITO_TITLE, titleMatches } from './model.js';

/** Where the pop-out sits: against the sidebar's right edge, its full height. */
function useBesideAnchor(anchor: RefObject<HTMLElement | null>): { left: number; top: number; bottom: number } {
  const [place, setPlace] = useState({ left: 0, top: 0, bottom: 0 });
  useLayoutEffect(() => {
    function measure(): void {
      const r = anchor.current?.getBoundingClientRect();
      if (!r) return;
      setPlace({ left: r.right, top: r.top, bottom: Math.max(0, window.innerHeight - r.bottom) });
    }
    measure();
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (anchor.current) observer?.observe(anchor.current);
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [anchor]);
  return place;
}

/** Inside a menu or dialog drawn over the page (a chat's menu, a delete confirmation): not "outside" the pop-out. */
function inFloatingLayer(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[role="menu"], [role="dialog"], [role="alertdialog"], [data-overlay-keep]') !== null;
}

export interface AppChatsPopoutProps {
  app: App;
  /** The app's chats, unarchived, in its sidebar order. */
  chats: Chat[];
  /** The chats needing the user: listed first, under Needs you. */
  needsYouIds: ReadonlySet<string>;
  /** One chat's row; picking it opens the chat as a tab and closes the pop-out (the caller's doing). */
  renderRow: (chat: Chat) => JSX.Element;
  /** The sidebar, which the pop-out sits beside; a click in it is left to the sidebar. */
  anchor: RefObject<HTMLElement | null>;
  /** `focus`: Esc or ✕, so focus goes back to the app's row. `pointer`: a click elsewhere, which keeps its focus. */
  onClose: (reason: 'focus' | 'pointer') => void;
  onOpenAppPage: () => void;
  onNewChat: () => void;
  onNewIncognitoChat: () => void;
  newChatDisabled: boolean;
  /** Shown in place of the list when there's something to say (a failed action). */
  footer?: ReactNode;
}

/**
 * One app's chats, popped out beside Code mode's apps-only sidebar (spec 2026-12-01-code-nav-design, layout A):
 * a box to filter them by title, the ones needing the user first, then the rest in the app's own order, and
 * "+ New chat" with "Incognito" beside it. The rows are the sidebar's own, with their status, menu, pin and rename. Esc or ✕ closes it, as
 * does a click anywhere but the sidebar, the pop-out itself or a menu or dialog over them.
 */
export function AppChatsPopout({ app, chats, needsYouIds, renderRow, anchor, onClose, onOpenAppPage, onNewChat, onNewIncognitoChat, newChatDisabled, footer }: AppChatsPopoutProps): JSX.Element {
  const place = useBesideAnchor(anchor);
  const [query, setQuery] = useState('');
  const boxRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  // The cursor starts in the filter. The caller keys the pop-out by app, so another app starts afresh.
  // Not on a phone: focus there brings the keyboard up over half the list before anything was asked for.
  useEffect(() => {
    if (typeof window.matchMedia === 'function' && window.matchMedia(PHONE_BREAKPOINT).matches) return;
    filterRef.current?.focus();
  }, []);

  useEffect(() => {
    function onPointerDown(e: PointerEvent): void {
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (boxRef.current?.contains(target) || anchor.current?.contains(target) || inFloatingLayer(target)) return;
      onCloseRef.current('pointer');
    }
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [anchor]);

  const q = query.trim();
  const shown = q === '' ? chats : chats.filter((c) => titleMatches(c.title, q));
  const needsYou = shown.filter((c) => needsYouIds.has(c.id));
  const rest = shown.filter((c) => !needsYouIds.has(c.id));

  return (
    <div
      ref={boxRef}
      role="dialog"
      aria-label={`${app.name} chats`}
      data-app-popout={app.id}
      data-testid="app-popout"
      onKeyDown={(e) => {
        // A rename field or a menu deals with its own Esc; anything else here closes the pop-out.
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        if (e.target instanceof HTMLInputElement && e.target !== filterRef.current) return;
        e.preventDefault();
        onClose('focus');
      }}
      style={{ left: place.left, top: place.top, bottom: place.bottom }}
      className="fixed z-30 flex w-[19rem] max-w-[calc(100vw-1rem)] flex-col border-r border-[var(--border-strong)] bg-[var(--bg-raised)] shadow-[8px_0_24px_rgb(0_0_0/0.35)]"
    >
      <div className="flex items-center gap-1 border-b border-[var(--border)] px-2 pt-2 pb-1.5">
        <h2 className="label-caps m-0 min-w-0 flex-1 truncate px-1 text-sm text-[var(--text)]">{app.name}</h2>
        <button
          type="button"
          onClick={onOpenAppPage}
          title="Open the app's home"
          className="shrink-0 rounded px-1.5 py-0.5 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-sunken)] hover:text-[var(--text)]"
        >
          App home
        </button>
        <button
          type="button"
          aria-label="Close"
          title="Close (Esc)"
          onClick={() => onClose('focus')}
          className="shrink-0 rounded px-1.5 py-0.5 text-sm leading-none text-[var(--text-muted)] hover:bg-[var(--bg-sunken)] hover:text-[var(--text)]"
        >
          ×
        </button>
      </div>
      <div className="px-2 py-1.5">
        <input
          ref={filterRef}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={`Find in ${app.name}...`}
          aria-label={`Find in ${app.name}`}
          className="w-full rounded-sm border border-[var(--border-strong)] bg-[var(--bg)] px-2 py-1 text-sm outline-none focus:border-[var(--accent)] focus-visible:ring-1 focus-visible:ring-[var(--accent)]"
        />
      </div>
      <div className="relative min-h-0 flex-1 overflow-y-auto px-1.5 pb-1" data-testid="app-popout-list">
        {needsYou.length > 0 && (
          <section aria-label="Needs you" className="mb-1">
            <h3 className="label-caps px-2 pt-1 pb-0.5 text-[11px] text-[var(--accent)]">Needs you</h3>
            <ul>{needsYou.map(renderRow)}</ul>
          </section>
        )}
        {rest.length > 0 && (
          <section aria-label={needsYou.length > 0 ? 'Other chats' : 'Chats'}>
            {needsYou.length > 0 && <h3 className="label-caps px-2 pt-1 pb-0.5 text-[11px] text-[var(--text-faint)]">Other chats</h3>}
            <ul>{rest.map(renderRow)}</ul>
          </section>
        )}
        {shown.length === 0 && (
          <p className="px-2 py-3 text-sm text-[var(--text-faint)]">{q === '' ? 'No chats yet.' : `No chats in ${app.name} match.`}</p>
        )}
        {footer}
      </div>
      <div className="flex items-center gap-1 border-t border-[var(--border)] p-1.5">
        <button
          type="button"
          data-testid={`app-popout-new-chat-${app.id}`}
          aria-label={`New chat in ${app.name}`}
          // aria-disabled, not disabled: a disabled button drops keyboard focus while a chat is being created.
          aria-disabled={newChatDisabled || undefined}
          onClick={newChatDisabled ? undefined : onNewChat}
          className="min-w-0 flex-1 rounded-sm px-2 py-1 text-left text-sm text-[var(--accent)] hover:bg-[var(--bg-sunken)] aria-disabled:opacity-40"
        >
          + New chat
        </button>
        <button
          type="button"
          aria-label={`New incognito chat in ${app.name}`}
          title={APP_INCOGNITO_TITLE}
          aria-disabled={newChatDisabled || undefined}
          onClick={newChatDisabled ? undefined : onNewIncognitoChat}
          className="btn flex shrink-0 items-center gap-1 px-2 py-0.5 text-xs"
        >
          <IncognitoIcon />
          Incognito
        </button>
      </div>
    </div>
  );
}
