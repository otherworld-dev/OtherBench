import type { JSX } from 'react';
import { InlineNameInput } from '../components/InlineNameInput.js';
import { MenuIcon } from '../components/icons.js';
import { useSwipe } from '../lib/useSwipe.js';
import { tabAppName, tabTitle } from '../state/openTabs.js';
import { usePhoneTabs } from '../state/phoneTabs.js';
import { isChatTab } from '../state/projectTab.js';
import { renameFromTab } from '../state/renameTab.js';
import { selectOverviewTotal, useOtherBenchStore } from '../state/store.js';
import { endTabRename, requestTabMenu, useTabRename } from '../state/tabMenu.js';

/** How far a finger goes along the bar to change tab. */
const SWIPE_PX = 48;

/**
 * The top of a phone's screen, in place of the tab strip (spec 2026-12-27-phone-tabs-design): the button that opens
 * the Chats screen, what is showing, how many things need the user (the Overview's count, as on the mode switch;
 * it opens the Chats screen too, where those chats carry their status words) and how many tabs are open, which opens
 * the Tabs screen. A swipe along it goes to the next or previous tab, and holding or tapping a chat's title opens its menu, the
 * one a right-click on its tab opens elsewhere, whose Rename edits the title here.
 */
export function PhoneBar({ onOpenDrawer }: { onOpenDrawer: () => void }): JSX.Element {
  const overviewOpen = useOtherBenchStore((s) => s.overviewOpen);
  const activeChatId = useOtherBenchStore((s) => s.activeChatId);
  const mode = useOtherBenchStore((s) => s.mode);
  const chats = useOtherBenchStore((s) => s.chats);
  const projects = useOtherBenchStore((s) => s.projects);
  const projectsLoaded = useOtherBenchStore((s) => s.projectsLoaded);
  const apps = useOtherBenchStore((s) => s.apps);
  const appsLoaded = useOtherBenchStore((s) => s.appsLoaded);
  const needsYou = useOtherBenchStore(selectOverviewTotal);
  const setActiveChatId = useOtherBenchStore((s) => s.setActiveChatId);
  const setPhoneTabsOpen = useOtherBenchStore((s) => s.setPhoneTabsOpen);
  const renamingId = useTabRename();
  const tabs = usePhoneTabs();

  const shown = overviewOpen ? null : activeChatId;
  const title = overviewOpen ? 'Overview' : ((shown && tabTitle(shown, { chats, projects, projectsLoaded, apps, appsLoaded })) ?? 'OtherBench');
  const appName = shown ? tabAppName(shown, { chats, apps }) : null;
  const chatId = shown && isChatTab(shown) && chats.some((c) => c.id === shown) ? shown : null;

  const swipe = useSwipe({
    threshold: SWIPE_PX,
    onSwipe: (direction) => {
      const at = tabs.findIndex((t) => t.id === shown && t.place === mode);
      const to = at === -1 ? undefined : tabs[at + (direction === 'left' ? 1 : -1)];
      if (to) setActiveChatId(to.id);
    },
  });

  return (
    <div data-testid="phone-bar" className="flex shrink-0 items-center gap-1 border-b border-[var(--border)] bg-[var(--bg-raised)] px-2 py-1 pt-[max(0.25rem,env(safe-area-inset-top))]">
      <button type="button" onClick={onOpenDrawer} aria-label="Open the sidebar" title="Chats" data-testid="phone-menu" className="btn flex size-11 shrink-0 items-center justify-center">
        <MenuIcon className="size-5" />
      </button>
      {chatId !== null && renamingId === chatId ? (
        <span className="min-w-0 flex-1 px-1">
          <InlineNameInput key={chatId} initial={title} label="Chat title" onCommit={(name) => void renameFromTab(chatId, name)} onCancel={endTabRename} />
        </span>
      ) : (
        <button
          type="button"
          data-testid="phone-title"
          aria-haspopup={chatId === null ? undefined : 'menu'}
          // An iPhone's browser says nothing of a long press, and a keyboard has none: a tap opens the menu too.
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            if (chatId !== null) requestTabMenu(chatId, { x: r.left, y: r.bottom });
          }}
          ref={swipe}
          onContextMenu={(e) => {
            if (chatId === null) return;
            e.preventDefault();
            requestTabMenu(chatId, { x: e.clientX, y: e.clientY });
          }}
          className="flex min-h-11 min-w-0 flex-1 touch-pan-y select-none flex-col justify-center px-1 text-left leading-tight"
        >
          {appName !== null && <span className="truncate text-xs text-[var(--text-faint)]">{appName}</span>}
          <span className="truncate text-sm font-medium">{title}</span>
        </button>
      )}
      {needsYou > 0 && (
        <button type="button" onClick={onOpenDrawer} data-testid="phone-needs-you" aria-label={`${needsYou} waiting for you`} className="flex h-11 min-w-11 shrink-0 items-center justify-center rounded-full px-1">
          <span className="rounded-full bg-[var(--accent)] px-2 text-xs tabular-nums text-[var(--bg)]">{needsYou}</span>
        </button>
      )}
      <button
        type="button"
        onClick={() => setPhoneTabsOpen(true)}
        data-testid="phone-tabs-button"
        aria-label={tabs.length === 1 ? '1 open tab' : `${tabs.length} open tabs`}
        className="btn flex size-11 shrink-0 items-center justify-center"
      >
        <span aria-hidden="true" className="flex size-6 items-center justify-center rounded border-2 border-current text-xs font-semibold tabular-nums">
          {tabs.length > 99 ? '∞' : tabs.length}
        </span>
      </button>
    </div>
  );
}
