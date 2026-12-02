import { useMemo, useRef, useState, type JSX } from 'react';
import type { App, Chat } from '@otherbench/core/ports/store.js';
import { Menu, type MenuItem } from '../components/Menu.js';
import { toast } from '../lib/toasts.js';
import { useNow } from '../lib/useNow.js';
import { api } from '../state/api.js';
import { openAppPopout } from '../state/appPopout.js';
import { needsYouChats, useChatActivity } from '../state/chatStatus.js';
import { useCodeAppsOnly } from '../state/codeAppsOnly.js';
import { appTabId } from '../state/appTab.js';
import { isModePlace } from '../state/mode.js';
import { useOtherBenchStore } from '../state/store.js';
import { appChats } from './sidebar/model.js';

/** How many of the app's other chats the menu lists before "More in <app>…". */
const MENU_CHATS = 15;

/**
 * An app chat's place, in its conversation header (spec 2026-12-01-code-nav-design): `App › Title ▾`. The app's name
 * shows its chats (popped out beside the apps-only sidebar, or its home with the full list); the title opens a menu
 * of the app's other chats, the ones needing the user first, then the latest, and "+ New chat in <app>". A picked
 * chat opens as a tab.
 */
export function ChatBreadcrumb({ chat, app }: { chat: Chat; app: App }): JSX.Element {
  const chats = useOtherBenchStore((s) => s.chats);
  const showAsTab = useOtherBenchStore((s) => s.showAsTab);
  const openAppHome = useOtherBenchStore((s) => s.openAppHome);
  // A tab set has no app list for the chats to pop out beside: the app's home joins the set instead.
  const inSet = useOtherBenchStore((s) => !isModePlace(s.mode));
  const [appsOnlySetting] = useCodeAppsOnly();
  const codeAppsOnly = appsOnlySetting && !inSet;
  const activity = useChatActivity();
  const now = useNow(60_000);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const titleRef = useRef<HTMLButtonElement>(null);

  const siblings = useMemo(() => {
    const waiting = new Set(needsYouChats(chats, activity, now).map((c) => c.id));
    const all = appChats(chats, app.id);
    const ranked = [...all].sort((a, b) => Number(waiting.has(b.id)) - Number(waiting.has(a.id)) || b.updatedAt - a.updatedAt);
    return { ranked, waiting };
  }, [chats, activity, now, app.id]);

  function showApp(): void {
    if (codeAppsOnly) openAppPopout(app.id);
    else if (inSet) showAsTab(appTabId(app.id));
    else openAppHome(app.id);
  }

  function open(chatId: string): void {
    showAsTab(chatId);
    useOtherBenchStore.getState().focusComposer(chatId);
  }

  async function newChat(): Promise<void> {
    try {
      const created = await api.chats.create({ appId: app.id });
      useOtherBenchStore.getState().upsertChat(created);
      open(created.id);
    } catch (err) {
      console.error('[otherbench-web] failed to create chat:', err);
      toast({ text: `Couldn't start a chat in ${app.name}.`, tone: 'error' });
    }
  }

  const listed = siblings.ranked.slice(0, MENU_CHATS);
  const items: MenuItem[] = [
    ...listed.map((c) => ({
      id: c.id,
      label: siblings.waiting.has(c.id) ? `${c.title} · needs you` : c.title,
      checked: c.id === chat.id,
      onSelect: () => open(c.id),
    })),
    ...(siblings.ranked.length > MENU_CHATS ? [{ id: 'more', label: `All ${siblings.ranked.length} chats in ${app.name}…`, onSelect: showApp }] : []),
    { id: 'new', label: `+ New chat in ${app.name}`, onSelect: () => void newChat() },
  ];

  return (
    <nav aria-label="Breadcrumb" data-testid="chat-breadcrumb" className="flex min-w-0 shrink items-center gap-1 text-sm">
      <button
        type="button"
        onClick={showApp}
        title={codeAppsOnly ? `Show ${app.name}'s chats` : `Open ${app.name}'s home`}
        className="max-w-[40%] shrink-0 truncate rounded px-1 text-[var(--text-muted)] hover:bg-[var(--bg-sunken)] hover:text-[var(--text)]"
      >
        {app.name}
      </button>
      <span aria-hidden="true" className="text-[var(--text-faint)]">
        ›
      </span>
      <button
        ref={titleRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={menuAt !== null}
        title={`${chat.title}: other chats in ${app.name}`}
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setMenuAt(menuAt ? null : { x: r.left, y: r.bottom });
        }}
        className="flex min-w-0 items-center gap-1 rounded px-1 font-medium hover:bg-[var(--bg-sunken)]"
      >
        <span className="truncate">{chat.title}</span>
        <span aria-hidden="true" className="shrink-0 text-xs text-[var(--text-muted)]">
          ▾
        </span>
      </button>
      {menuAt && (
        <Menu
          label={`Chats in ${app.name}`}
          items={items}
          position={menuAt}
          onClose={(reason) => {
            setMenuAt(null);
            if (reason === 'dismiss') titleRef.current?.focus();
          }}
        />
      )}
    </nav>
  );
}
