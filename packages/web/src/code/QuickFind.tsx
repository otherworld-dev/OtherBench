import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { StatusWord } from '../components/StatusWord.js';
import { tabTintStyle } from '../components/tabStyles.js';
import { useNow } from '../lib/useNow.js';
import { openAppPopout } from '../state/appPopout.js';
import { chatStatus, needsYouChats, useChatActivity } from '../state/chatStatus.js';
import { useCodeAppsOnly } from '../state/codeAppsOnly.js';
import { appTabId } from '../state/appTab.js';
import { isModePlace } from '../state/mode.js';
import { tabOwnerName } from '../state/openTabs.js';
import { useOtherBenchStore } from '../state/store.js';
import { setPlace } from '../state/tabSets.js';
import { tintOf } from '../state/tabTint.js';
import { onQuickFindRequest } from './quickFindOpen.js';
import { quickFindResults, type QuickFindItem } from './quickFindModel.js';

/** Ctrl+K (Cmd+K on a Mac) and nothing else held. */
function isQuickFindKey(e: KeyboardEvent): boolean {
  return e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey;
}

function itemKey(item: QuickFindItem): string {
  if (item.kind === 'set') return `set-${item.set.id}`;
  return item.kind === 'chat' ? `chat-${item.chat.id}` : `app-${item.app.id}`;
}

/**
 * Quick find (spec 2026-12-01-code-nav-design): Ctrl+K in Code mode opens a box that finds a Code chat or an app by
 * a few letters of its name. ↑/↓ pick, Enter opens (a chat as a tab; an app pops its chats out beside the sidebar,
 * or opens its home when the sidebar lists chats under each app), Esc closes and focus goes back. In a tab set
 * (spec 2026-12-02-tab-sets-design) it finds every chat and the sets too, and what is picked joins the set: that is how
 * chats are added. Not in Chat mode, and not from a Code terminal, where Ctrl+K belongs to the shell.
 */
export function QuickFind(): JSX.Element | null {
  const mode = useOtherBenchStore((s) => s.mode);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent): void {
      if (!isQuickFindKey(e)) return;
      if (useOtherBenchStore.getState().mode === 'chat') return;
      if (e.target instanceof Element && e.target.closest('[data-terminal]') !== null) return;
      e.preventDefault();
      setOpen((was) => !was);
    }
    window.addEventListener('keydown', onKeyDown, true);
    const off = onQuickFindRequest(() => setOpen(true));
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      off();
    };
  }, []);

  if (!open || mode === 'chat') return null;
  return <QuickFindDialog onClose={() => setOpen(false)} />;
}

function QuickFindDialog({ onClose }: { onClose: () => void }): JSX.Element {
  const chats = useOtherBenchStore((s) => s.chats);
  const apps = useOtherBenchStore((s) => s.apps);
  const projects = useOtherBenchStore((s) => s.projects);
  const tabSets = useOtherBenchStore((s) => s.tabSets);
  const inSet = useOtherBenchStore((s) => !isModePlace(s.mode));
  const setMode = useOtherBenchStore((s) => s.setMode);
  const tabs = useOtherBenchStore((s) => s.paneState.tabs);
  const showAsTab = useOtherBenchStore((s) => s.showAsTab);
  const focusComposer = useOtherBenchStore((s) => s.focusComposer);
  const openAppHome = useOtherBenchStore((s) => s.openAppHome);
  const [codeAppsOnly] = useCodeAppsOnly();
  const activity = useChatActivity();
  const now = useNow(60_000);
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const needsYou = useMemo(() => new Set(needsYouChats(chats, activity, now).map((c) => c.id)), [chats, activity, now]);
  const items = useMemo(() => quickFindResults(chats, apps, query, needsYou, inSet ? tabSets : null), [chats, apps, query, needsYou, inSet, tabSets]);
  const at = Math.min(picked, Math.max(0, items.length - 1));

  // Focus goes back to whatever had it when the box opened.
  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputRef.current?.focus();
    return () => {
      if (before?.isConnected) before.focus();
    };
  }, []);

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${at}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [at]);

  function choose(item: QuickFindItem | undefined): void {
    if (!item) return;
    onClose();
    if (item.kind === 'set') {
      setMode(setPlace(item.set.id));
    } else if (item.kind === 'chat') {
      showAsTab(item.chat.id);
      focusComposer(item.chat.id);
    } else if (inSet) {
      showAsTab(appTabId(item.app.id));
    } else if (codeAppsOnly) {
      openAppPopout(item.app.id);
    } else {
      openAppHome(item.app.id);
    }
  }

  const tabSet = new Set(tabs);
  const optionId = (i: number): string => `quick-find-option-${i}`;
  const firstChat = items.findIndex((i) => i.kind === 'chat');
  const waiting = (i: number): boolean => {
    const item = items[i];
    return item?.kind === 'chat' && needsYou.has(item.chat.id);
  };
  /** The heading over line `i`, if a section starts there: Apps and Chats when typed; Needs you and Recent when not. */
  function headingAt(i: number): string | null {
    if (items[i]?.kind === 'set') return i === 0 ? 'Sets' : null;
    if (items[i]?.kind === 'app') return items[i - 1]?.kind === 'app' ? null : 'Apps';
    if (query.trim() !== '') return i === firstChat ? 'Chats' : null;
    if (i === 0) return waiting(0) ? 'Needs you' : 'Recent';
    return !waiting(i) && waiting(i - 1) ? 'Recent' : null;
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 px-4 pt-[12vh]" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label="Quick find" data-testid="quick-find" className="flex max-h-[70vh] w-full max-w-xl flex-col overflow-hidden rounded-md border border-[var(--border-strong)] bg-[var(--bg-raised)] shadow-2xl">
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="quick-find-list"
          aria-autocomplete="list"
          aria-activedescendant={items.length > 0 ? optionId(at) : undefined}
          aria-label={inSet ? 'Find a chat, app or set' : 'Find a Code chat or app'}
          placeholder={inSet ? 'Add a chat or app, or go to a set...' : 'Find a chat or app...'}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setPicked(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              if (items.length === 0) return;
              setPicked((at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
            } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              choose(items[at]);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            } else if (e.key === 'Tab') {
              e.preventDefault();
            }
          }}
          className="w-full border-b border-[var(--border)] bg-transparent px-4 py-3 text-base outline-none"
        />
        <ul ref={listRef} id="quick-find-list" role="listbox" aria-label="Matches" className="min-h-0 flex-1 overflow-y-auto py-1">
          {items.map((item, i) => {
            const heading = headingAt(i);
            const app = item.kind === 'set' ? null : item.app;
            const status = item.kind === 'chat' ? chatStatus(item.chat, activity, now) : null;
            return (
              <li key={itemKey(item)} role="presentation">
                {heading && <div className="label-caps px-4 pt-2 pb-0.5 text-[11px] text-[var(--text-faint)]">{heading}</div>}
                <div
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === at}
                  data-index={i}
                  data-testid={`quick-find-${itemKey(item)}`}
                  onPointerMove={() => i !== at && setPicked(i)}
                  onClick={() => choose(item)}
                  className={`flex cursor-pointer items-center gap-2.5 px-4 py-1.5 text-sm ${i === at ? 'bg-[color-mix(in_srgb,var(--accent)_18%,transparent)]' : ''} ${item.kind === 'chat' && item.archived ? 'opacity-60' : ''}`}
                >
                  {app ? (
                    <span
                      style={tabTintStyle(tintOf(`app:${app.id}`))}
                      className="max-w-[9rem] shrink-0 truncate rounded border border-[var(--tab-tint)] bg-[color-mix(in_srgb,var(--tab-tint)_var(--tab-wash),transparent)] px-1.5 text-xs text-[var(--text-muted)]"
                    >
                      {app.name}
                    </span>
                  ) : (
                    <span className="max-w-[9rem] shrink-0 truncate rounded border border-[var(--border)] px-1.5 text-xs text-[var(--text-faint)]">
                      {item.kind === 'set' ? 'Set' : item.kind === 'chat' && item.chat.appId === null ? tabOwnerName(item.chat.id, { chats, projects, projectsLoaded: true, apps, appsLoaded: true }) : 'Unknown app'}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate">{item.kind === 'chat' ? item.chat.title : item.kind === 'set' ? item.set.name : inSet ? 'Add its home page' : 'Show its chats'}</span>
                  {item.kind === 'chat' && item.archived && <span className="shrink-0 text-xs text-[var(--text-faint)]">archived</span>}
                  {item.kind === 'chat' && tabSet.has(item.chat.id) && <span className="shrink-0 text-xs text-[var(--text-faint)]">tab</span>}
                  {status && <StatusWord status={status} testId={`quick-find-status-${item.kind === 'chat' ? item.chat.id : ''}`} left={item.kind === 'chat' ? item.chat.head?.agentStatus?.left : undefined} />}
                </div>
              </li>
            );
          })}
          {items.length === 0 && <li className="px-4 py-3 text-sm text-[var(--text-faint)]">{query.trim() === '' ? inSet ? 'No chats yet.' : 'No Code chats yet.' : 'Nothing matches.'}</li>}
        </ul>
        <div className="flex gap-4 border-t border-[var(--border)] px-4 py-1.5 text-xs text-[var(--text-faint)]">
          <span>↑↓ pick</span>
          <span>Enter open</span>
          <span>Esc close</span>
        </div>
      </div>
    </div>
  );
}
