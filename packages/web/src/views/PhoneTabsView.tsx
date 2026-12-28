import { useEffect, useRef, useState, type JSX } from 'react';
import { AppsIcon, FileIcon, FolderIcon } from '../components/icons.js';
import { Menu } from '../components/Menu.js';
import { Overlay } from '../components/Overlay.js';
import { StatusWord } from '../components/StatusWord.js';
import { toast } from '../lib/toasts.js';
import { useNow } from '../lib/useNow.js';
import { useSwipe } from '../lib/useSwipe.js';
import { useCreateChat } from '../panes/sidebar/useCreateChat.js';
import { parseAppTab } from '../state/appTab.js';
import { chatStatus, useChatActivity, type ChatActivity } from '../state/chatStatus.js';
import { closePhoneTabs, usePhoneTabs, type PhoneTabRow } from '../state/phoneTabs.js';
import { useOtherBenchStore } from '../state/store.js';
import { setOfPlace } from '../state/tabSets.js';
import { doneAt, useTabTidySetting } from '../state/tabTidy.js';
import { tabKind, type TabKind } from '../state/tabTint.js';
import { parseViewTab } from '../viewer/items.js';

const KIND_ICONS: Partial<Record<TabKind, typeof FileIcon>> = { file: FileIcon, app: AppsIcon, project: FolderIcon };

/** How far a row is dragged sideways to close its tab. */
const CLOSE_PX = 110;

const BUTTON = 'btn flex size-11 shrink-0 items-center justify-center';

/**
 * A phone's Tabs screen (spec 2026-12-27-phone-tabs-design), opened by the count in the top bar as Firefox's is:
 * every open tab, Chat's then Code's, or a showing tab set's. Tapping one goes to it; ✕ or a sideways swipe closes
 * it, with Undo in a toast. + starts a chat, in the open chat's app when it has one, as Code's chats need one. Back
 * or × returns to the chat.
 */
export function PhoneTabsView({ onClose }: { onClose: () => void }): JSX.Element {
  const tabs = usePhoneTabs();
  const mode = useOtherBenchStore((s) => s.mode);
  const activeChatId = useOtherBenchStore((s) => s.activeChatId);
  const overviewOpen = useOtherBenchStore((s) => s.overviewOpen);
  const chats = useOtherBenchStore((s) => s.chats);
  const apps = useOtherBenchStore((s) => s.apps);
  const profiles = useOtherBenchStore((s) => s.profiles);
  const set = useOtherBenchStore((s) => s.tabSets.find((t) => t.id === setOfPlace(s.mode)));
  const activity = useChatActivity();
  const now = useNow(60_000);
  const [fadeDone] = useTabTidySetting();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const { creating, createChat } = useCreateChat({
    profiles,
    lookup: () => undefined,
    setError: (error) => {
      if (typeof error === 'string') toast({ text: error, tone: 'error' });
    },
  });

  useEffect(() => {
    list.current?.querySelector('[data-active]')?.scrollIntoView?.({ block: 'center' });
  }, []);

  const appId = activeChatId === null ? null : (parseAppTab(activeChatId) ?? chats.find((c) => c.id === (parseViewTab(activeChatId)?.chatId ?? activeChatId))?.appId ?? null);
  const app = apps.find((a) => a.id === appId);
  const done = tabs.filter((t) => t.chat && doneAt(t.chat) !== null);
  const groups = set
    ? [{ name: null, rows: tabs }]
    : [
        { name: 'Chat', rows: tabs.filter((t) => t.place === 'chat') },
        { name: 'Code', rows: tabs.filter((t) => t.place === 'code') },
      ].filter((g) => g.rows.length > 0);
  const count = tabs.length === 1 ? '1 tab' : `${tabs.length} tabs`;

  return (
    <Overlay label="Open tabs" testId="phone-tabs" onEscape={onClose}>
      <div className="flex shrink-0 items-center gap-1 border-b border-[var(--border)] bg-[var(--bg-raised)] px-2 py-1 pt-[max(0.25rem,env(safe-area-inset-top))]">
        <h1 className="min-w-0 flex-1 truncate px-1 text-base font-medium">{set ? `${set.name}: ${count}` : count}</h1>
        <button
          type="button"
          aria-label={app ? `New chat in ${app.name}` : 'New chat'}
          disabled={creating || (!app && profiles.length === 0)}
          onClick={() => void createChat(app ? { appId: app.id } : undefined)}
          className={BUTTON}
        >
          <span aria-hidden="true" className="text-xl leading-none">+</span>
        </button>
        <button
          ref={menuButton}
          type="button"
          aria-label="Tab options"
          aria-haspopup="menu"
          aria-expanded={menu !== null}
          // Keeps the open menu's outside-click handler from closing it first, so the button toggles.
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setMenu(menu ? null : { x: r.left, y: r.bottom });
          }}
          className={BUTTON}
        >
          <span aria-hidden="true">⋮</span>
        </button>
        <button type="button" aria-label="Close" onClick={onClose} className={BUTTON}>
          <span aria-hidden="true">×</span>
        </button>
      </div>
      {menu && (
        <Menu
          label="Tab options"
          position={menu}
          items={[
            { id: 'close-done', label: 'Close Done tabs', disabled: done.length === 0, onSelect: () => closePhoneTabs(done.map((t) => t.id)) },
            { id: 'close-all', label: 'Close all tabs', disabled: tabs.length === 0, onSelect: () => closePhoneTabs(tabs.map((t) => t.id)) },
          ]}
          onClose={(reason) => {
            setMenu(null);
            if (reason !== 'pointer') menuButton.current?.focus();
          }}
        />
      )}
      {/* Room at the end, so a toast doesn't cover the last tab. */}
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-2 pb-24 pt-1">
        {tabs.length === 0 && <p className="px-2 py-6 text-center text-sm text-[var(--text-muted)]">No open tabs.</p>}
        {groups.map((g) => (
          <section key={g.name ?? 'set'} aria-label={g.name ?? set?.name}>
            {g.name && <h2 className="px-2 pb-1 pt-3 text-xs font-semibold text-[var(--text-muted)]">{g.name}</h2>}
            <ul className="flex flex-col gap-1.5">
              {g.rows.map((t) => (
                <TabRow
                  key={t.id}
                  tab={t}
                  active={!overviewOpen && t.id === activeChatId && t.place === mode}
                  faded={fadeDone && t.place !== 'chat' && t.chat !== undefined && doneAt(t.chat) !== null}
                  activity={activity}
                  now={now}
                />
              ))}
            </ul>
          </section>
        ))}
      </div>
    </Overlay>
  );
}

function TabRow({ tab, active, faded, activity, now }: { tab: PhoneTabRow; active: boolean; faded: boolean; activity: ChatActivity; now: number }): JSX.Element {
  const setActiveChatId = useOtherBenchStore((s) => s.setActiveChatId);
  const [dx, setDx] = useState(0);
  const swipe = useSwipe({ threshold: CLOSE_PX, onMove: setDx, onSwipe: () => closePhoneTabs([tab.id]) });
  const status = tab.chat ? chatStatus(tab.chat, activity, now) : null;
  const KindIcon = KIND_ICONS[tabKind(tab.id)];
  return (
    <li
      data-testid={`phone-tab-${tab.id}`}
      data-active={active ? 'true' : undefined}
      data-done={faded ? 'true' : undefined}
      ref={swipe}
      style={dx === 0 ? undefined : { transform: `translateX(${dx}px)`, opacity: Math.max(0.3, 1 - Math.abs(dx) / (CLOSE_PX * 2)) }}
      className={`flex touch-pan-y items-center rounded border bg-[var(--bg-raised)] ${active ? 'border-[var(--accent)]' : 'border-[var(--border)]'} ${faded && !active ? 'opacity-60' : ''}`}
    >
      <button type="button" aria-current={active ? 'true' : undefined} onClick={() => setActiveChatId(tab.id)} className="flex min-h-14 min-w-0 flex-1 items-center gap-2 py-2 pl-3 text-left">
        {KindIcon && <KindIcon className="size-4 shrink-0 text-[var(--text-muted)]" />}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          {(tab.owner !== '' || status) && (
            <span className="flex min-w-0 items-center gap-2 text-xs text-[var(--text-muted)]">
              {tab.owner !== '' && <span className="truncate">{tab.owner}</span>}
              {status && <StatusWord status={status} left={tab.chat?.head?.agentStatus?.left} testId={`phone-tab-status-${tab.id}`} />}
            </span>
          )}
          <span className="truncate text-base">{tab.title}</span>
        </span>
      </button>
      <button type="button" aria-label={`Close tab ${tab.title}`} onClick={(e) => {
        // The button goes with its row, so focus moves to the row beside it.
        const row = e.currentTarget.closest('li');
        (row?.nextElementSibling ?? row?.previousElementSibling)?.querySelector('button')?.focus();
        closePhoneTabs([tab.id]);
      }} className="flex size-12 shrink-0 items-center justify-center text-[var(--text-muted)]">
        <span aria-hidden="true">✕</span>
      </button>
    </li>
  );
}
