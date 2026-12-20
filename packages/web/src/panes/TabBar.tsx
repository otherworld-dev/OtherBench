import { ReadOnlyChip } from '../components/ReadOnlyChip.js';
import { useEffect, useMemo, useRef, useState, type DragEvent, type JSX, type KeyboardEvent, type ReactNode } from 'react';
import { projectDisplayNameById } from '@otherbench/core/domain/projects.js';
import { AppsIcon, FileIcon, FolderIcon, PinIcon } from '../components/icons.js';
import { InlineNameInput } from '../components/InlineNameInput.js';
import { Menu } from '../components/Menu.js';
import { toast } from '../lib/toasts.js';
import { api } from '../state/api.js';
import { endTabRename, requestTabMenu, useTabRename } from '../state/tabMenu.js';
import { StatusWord } from '../components/StatusWord.js';
import { tabShellClass, tabTintStyle } from '../components/tabStyles.js';
import { useNow } from '../lib/useNow.js';
import { openQuickFind } from '../code/quickFindOpen.js';
import { closeTabs } from '../state/closeTabs.js';
import { isModePlace } from '../state/mode.js';
import { tabAppName, tabTitle } from '../state/openTabs.js';
import { chatStatus, useChatActivity } from '../state/chatStatus.js';
import { doneAt, useTabTidy } from '../state/tabTidy.js';
import { isAllAppsTab } from '../state/allAppsTab.js';
import { parseAppTab } from '../state/appTab.js';
import { openChatFromClick } from '../state/openChatFromClick.js';
import { LAYOUTS, paneTabs, type Layout } from '../state/panes.js';
import { isChatTab, parseProjectTab } from '../state/projectTab.js';
import { useOtherBenchStore, WINDOW_ROLE } from '../state/store.js';
import { setHoveredTabOwner } from '../state/tabHover.js';
import { tabKind, tabOwner, tabTint, type TabKind } from '../state/tabTint.js';
import { CHAT_DRAG_MIME, isContextMenuKey } from './sidebar/ChatRow.js';
import { itemName, parseViewTab } from '../viewer/items.js';
import { tabStripItems } from './tabStripMenu.js';

/** `dataTransfer` type a dragged tab carries; its value is the chat id. */
export const TAB_DRAG_MIME = 'application/x-otherbench-tab';

function carries(e: DragEvent, type: string): boolean {
  return Array.from(e.dataTransfer.types).includes(type);
}

/** Small pictures of each layout for the picker. */
function LayoutIcon({ layout }: { layout: Layout }): JSX.Element {
  const cells: Record<Layout, [number, number, number, number][]> = {
    single: [[1, 1, 14, 10]],
    'columns-2': [[1, 1, 6.5, 10], [8.5, 1, 6.5, 10]],
    'rows-2': [[1, 1, 14, 4.5], [1, 6.5, 14, 4.5]],
    'columns-3': [[1, 1, 4, 10], [6, 1, 4, 10], [11, 1, 4, 10]],
    'main-right-2': [[1, 1, 8.5, 10], [10.5, 1, 4.5, 4.5], [10.5, 6.5, 4.5, 4.5]],
    'grid-4': [[1, 1, 6.5, 4.5], [8.5, 1, 6.5, 4.5], [1, 6.5, 6.5, 4.5], [8.5, 6.5, 6.5, 4.5]],
  };
  return (
    <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden="true">
      {cells[layout].map(([x, y, w, h], i) => (
        <rect key={i} x={x} y={y} width={w} height={h} rx="1" fill="none" stroke="currentColor" strokeWidth="1.2" />
      ))}
    </svg>
  );
}

/** The icon that marks a tab that isn't a chat. A chat has none, which leaves room for its status word. */
const KIND_ICONS: Partial<Record<TabKind, typeof FileIcon>> = { file: FileIcon, app: AppsIcon, project: FolderIcon };

/**
 * Tabs across the top of the chat area (#824): chats the user opened as tabs
 * ("Open in new tab", or dragging a chat here), from any project, plus the
 * layout picker. A tab shows its chat in the focused pane, or focuses the
 * pane already showing it; in a multi-pane layout each visible tab is
 * numbered with its pane, and one in a pinned pane has a pin. ✕ only closes the tab. A word says what a chat
 * wants or is doing, as its sidebar row does. Shown even with no tabs, as it holds
 * the layout picker and is where a chat is dragged to become a tab; hidden only on a narrow
 * screen with no tabs, where there is no picker.
 *
 * A right-click on a tab (or Shift+F10 on it) opens a menu: a chat's is its sidebar menu with Close tab and Close
 * other tabs on top (the sidebar draws it, state/tabMenu.ts), and its Rename edits the title in the tab; any other
 * tab's just closes tabs.
 *
 * Hovering a tab lights its app's or project's heading in the sidebar.
 *
 * In Code mode a Done chat's tab fades (state/tabTidy.ts); it never closes by itself.
 *
 * Tabs of one app or project share a tint, and a file, app or project tab has a small icon
 * (spec 2026-11-29-tab-tints-design); the open tab has a line of the accent along its top. A chat in an app (or a
 * file from one) names the app in small text above its title.
 *
 * With several panes each has its own strip above it (spec 2026-12-10-pane-tabs-design): `pane` says whose, and it
 * holds only that pane's tabs. A tab clicked there shows in that pane, even a pinned one; one dropped there joins it.
 * The menu's Move items send a tab to the pane beside it. A chat a pane shows without a tab (opened from the
 * sidebar) sits at the end of its strip as a faded, italic preview: double-click it, or move it, to keep it as a tab.
 * The layout picker sits in the top-right pane's strip, `layoutPicker`.
 */
export function TabBar({
  narrow,
  pane,
  leading,
  trailing,
  layoutPicker = pane === undefined,
}: {
  narrow: boolean;
  /** The pane whose strip this is; none for the one strip over a lone pane or a narrow window, which holds every tab. */
  pane?: number;
  /**
   * What starts the strip's line: on a phone, the button that opens the Chats screen, so it and the tabs share one
   * line instead of taking two. With it the strip shows even with no tab open, since it is then the top of the screen.
   */
  leading?: ReactNode;
  /** Controls at the strip's right end: a pane's pin and maximise. */
  trailing?: ReactNode;
  layoutPicker?: boolean;
}): JSX.Element | null {
  const chats = useOtherBenchStore((s) => s.chats);
  const projects = useOtherBenchStore((s) => s.projects);
  const projectsLoaded = useOtherBenchStore((s) => s.projectsLoaded);
  const apps = useOtherBenchStore((s) => s.apps);
  const appsLoaded = useOtherBenchStore((s) => s.appsLoaded);
  const paneState = useOtherBenchStore((s) => s.paneState);
  const activeChatId = useOtherBenchStore((s) => s.activeChatId);
  const activity = useChatActivity();
  const now = useNow(60_000);
  const tidy = useTabTidy();
  const setActiveChatId = useOtherBenchStore((s) => s.setActiveChatId);
  const openTab = useOtherBenchStore((s) => s.openTab);
  const placeChat = useOtherBenchStore((s) => s.placeChat);
  const dropTabInPane = useOtherBenchStore((s) => s.dropTabInPane);
  const focusComposer = useOtherBenchStore((s) => s.focusComposer);
  const mode = useOtherBenchStore((s) => s.mode);
  const saveTabsAsSet = useOtherBenchStore((s) => s.saveTabsAsSet);
  const moveTab = useOtherBenchStore((s) => s.moveTab);
  const setLayout = useOtherBenchStore((s) => s.setLayout);
  const [dropBefore, setDropBefore] = useState<string | null | undefined>(undefined);
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  // The layout picker is one button with a dropdown, rather than a button per layout, to save room.
  const [layoutMenu, setLayoutMenu] = useState<{ x: number; y: number } | null>(null);
  const layoutButton = useRef<HTMLButtonElement>(null);
  // The menu of a tab that isn't a chat (a file, a project's or app's page): it only closes tabs.
  const [tabMenu, setTabMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const renamingId = useTabRename();
  // The tab under the pointer. A tab closed from under it gets no mouseleave, so its app would stay lit.
  const hoveredId = useRef<string | null>(null);
  useEffect(() => {
    if (hoveredId.current !== null && !paneState.tabs.includes(hoveredId.current)) {
      hoveredId.current = null;
      setHoveredTabOwner(null);
    }
  }, [paneState.tabs]);
  useEffect(() => () => setHoveredTabOwner(null), []);
  const upsertChat = useOtherBenchStore((s) => s.upsertChat);
  const currentLayout = LAYOUTS.find((l) => l.id === paneState.layout) ?? LAYOUTS[0]!;

  const inSet = !isModePlace(mode);
  // What this strip's pane shows (the focused pane's is the active chat); the lone strip's is the focused pane's.
  const shownHere = pane === undefined || pane === paneState.focusedPane ? activeChatId : (paneState.panes[pane] ?? null);
  const tabs = useMemo(() => {
    const ids = pane === undefined ? paneState.tabs : paneTabs(paneState, pane);
    const titled = ids.flatMap((id) => {
      const title = tabTitle(id, { chats, projects, projectsLoaded, apps, appsLoaded });
      if (title === null) return [];
      // An archived chat stays in its set but waits out of sight, back if it is unarchived.
      if (inSet && !paneState.panes.includes(id) && (chats.find((c) => c.id === id)?.archivedAt ?? null) !== null) return [];
      return [{ id, title, app: tabAppName(id, { chats, apps }), preview: false }];
    });
    // The chat on show without a tab, as a preview at the end.
    if (shownHere === null || paneState.tabs.includes(shownHere)) return titled;
    const title = tabTitle(shownHere, { chats, projects, projectsLoaded, apps, appsLoaded });
    return title === null ? titled : [...titled, { id: shownHere, title, app: tabAppName(shownHere, { chats, apps }), preview: true }];
  }, [paneState, pane, shownHere, inSet, chats, projects, projectsLoaded, apps, appsLoaded]);
  const multi = !narrow && paneState.panes.length > 1;
  // A tab whose chat is in an app names the app in small text over its title. While any tab here has one, every
  // tab keeps that line (blank for the rest), so the strip's tabs stay one height.
  const appLine = tabs.some((t) => t.app !== null);
  const paneOf = (chatId: string): number => (paneState.focusedPane >= 0 && chatId === activeChatId ? paneState.focusedPane : paneState.panes.indexOf(chatId));

  if (tabs.length === 0 && narrow && !inSet && !leading) return null;

  /** Shows `id`: in this strip's pane, or for the lone strip where the sidebar would. */
  function show(id: string): void {
    if (pane === undefined) setActiveChatId(id);
    else placeChat(pane, id);
  }

  function select(id: string): void {
    show(id);
    setTimeout(() => tabRefs.current.get(id)?.focus(), 0);
  }

  /** A tab's menu at `position`: a chat's is the sidebar's chat menu, any other tab's closes tabs. */
  function openMenu(id: string, position: { x: number; y: number }): void {
    if (isChatTab(id) && chats.some((c) => c.id === id)) requestTabMenu(id, position);
    else setTabMenu({ id, ...position });
  }

  async function rename(id: string, title: string): Promise<void> {
    endTabRename();
    try {
      upsertChat(await api.chats.patch(id, { title }));
    } catch (err) {
      console.error(`[otherbench-web] failed to rename chat ${id}:`, err);
      toast({ text: "Couldn't rename the chat.", tone: 'error' });
    }
    setTimeout(() => tabRefs.current.get(id)?.focus(), 0);
  }

  function onKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number): void {
    if (isContextMenuKey(e)) {
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      openMenu(tabs[index]!.id, { x: r.left + 16, y: r.bottom });
      return;
    }
    const next = e.key === 'ArrowRight' ? tabs[index + 1] : e.key === 'ArrowLeft' ? tabs[index - 1] : e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs.at(-1) : undefined;
    if (next) {
      e.preventDefault();
      select(next.id);
    } else if (e.key === 'Delete') {
      e.preventDefault();
      closeTabs([tabs[index]!.id]);
    }
  }

  /** A tab dropped here moves; a chat dragged from the sidebar opens as a tab here. */
  function onDrop(e: DragEvent, beforeId: string | null): void {
    const tabId = e.dataTransfer.getData(TAB_DRAG_MIME);
    const chatId = e.dataTransfer.getData(CHAT_DRAG_MIME);
    setDropBefore(undefined);
    if (!tabId && !chatId) return;
    e.preventDefault();
    e.stopPropagation();
    const id = tabId || chatId;
    if (pane !== undefined) {
      dropTabInPane(pane, id, beforeId);
      return;
    }
    if (!paneState.tabs.includes(id)) openTab(id);
    moveTab(id, beforeId);
  }

  function onDragOver(e: DragEvent, beforeId: string | null): void {
    if (!carries(e, TAB_DRAG_MIME) && !carries(e, CHAT_DRAG_MIME)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    if (dropBefore !== beforeId) setDropBefore(beforeId);
  }

  return (
    <div
      data-testid={pane === undefined ? 'tab-bar' : `tab-bar-${pane}`}
      className={`flex items-center gap-1 border-b border-[var(--border)] bg-[var(--bg-raised)] ${pane === undefined ? 'px-2 pt-1.5' : 'px-1 pt-1'}`}
      onDragOver={(e) => onDragOver(e, null)}
      onDragLeave={(e) => {
        if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
        setDropBefore(undefined);
      }}
      onDrop={(e) => onDrop(e, null)}
    >
      {leading && <div className="mb-1 flex shrink-0 items-center">{leading}</div>}
      <div role="tablist" aria-label={pane === undefined ? 'Open tabs' : `Pane ${pane + 1} tabs`} className="flex min-w-0 flex-1 items-end gap-0.5 overflow-x-auto">
        {tabs.map((t, index) => {
          const inPane = paneOf(t.id);
          const active = t.id === shownHere;
          // Only a chat has a reply to wait on; a viewer or project tab never shows a word.
          const chat = isChatTab(t.id) ? chats.find((c) => c.id === t.id) : undefined;
          const status = chat ? chatStatus(chat, activity, now) : null;
          const tint = tabTint(t.id, chats);
          const faded = tidy && chat !== undefined && !active && doneAt(chat) !== null;
          const KindIcon = KIND_ICONS[tabKind(t.id)];
          return (
            <div
              key={t.id}
              data-testid={`tab-${t.id}`}
              data-drop-before={dropBefore === t.id ? 'true' : undefined}
              data-active={active ? 'true' : undefined}
              data-tint={tint ?? undefined}
              data-done={faded ? 'true' : undefined}
              data-preview={t.preview ? 'true' : undefined}
              style={tabTintStyle(tint)}
              draggable={renamingId !== t.id}
              onDragStart={(e) => {
                e.dataTransfer.setData(TAB_DRAG_MIME, t.id);
                e.dataTransfer.effectAllowed = 'move';
              }}
              onDragEnd={() => setDropBefore(undefined)}
              onDragOver={(e) => onDragOver(e, t.preview ? null : t.id)}
              onDrop={(e) => onDrop(e, t.preview ? null : t.id)}
              // A preview double-clicked is kept as a tab, where it is.
              onDoubleClick={t.preview ? () => openTab(t.id) : undefined}
              onContextMenu={(e) => {
                e.preventDefault();
                openMenu(t.id, { x: e.clientX, y: e.clientY });
              }}
              // The sidebar lights the tab's app or project while the pointer is on it (state/tabHover.ts).
              onMouseEnter={() => {
                hoveredId.current = t.id;
                setHoveredTabOwner(tabOwner(t.id, chats));
              }}
              onMouseLeave={() => {
                hoveredId.current = null;
                setHoveredTabOwner(null);
              }}
              className={`group flex max-w-[14rem] shrink-0 items-center ${tabShellClass(active, tint !== null)} ${dropBefore === t.id ? 'shadow-[inset_2px_0_0_var(--accent)]' : ''} ${faded || t.preview ? 'opacity-60 hover:opacity-100' : ''} ${t.preview ? 'italic' : ''}`}
            >
              {renamingId === t.id && chat ? (
                <span className="w-44 px-1 py-0.5">
                  <InlineNameInput
                    initial={chat.title}
                    label="Chat title"
                    onCommit={(title) => void rename(t.id, title)}
                    onCancel={() => {
                      endTabRename();
                      setTimeout(() => tabRefs.current.get(t.id)?.focus(), 0);
                    }}
                  />
                </span>
              ) : (
              <button
                ref={(el) => {
                  if (el) tabRefs.current.set(t.id, el);
                  else tabRefs.current.delete(t.id);
                }}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active || (!tabs.some((x) => x.id === shownHere) && index === 0) ? 0 : -1}
                // A click goes on to the message box; the arrow keys (and Enter) keep to the tabs.
                onClick={(e) => {
                  if (e.detail === 0 || !isChatTab(t.id)) select(t.id);
                  else if (pane === undefined) openChatFromClick(t.id, e);
                  else {
                    show(t.id);
                    focusComposer(t.id);
                  }
                }}
                onKeyDown={(e) => onKeyDown(e, index)}
                title={t.preview ? `${t.title} (not kept as a tab: double-click to keep it)` : t.title}
                className={`flex min-w-0 items-center gap-1.5 py-1 pl-2.5 pr-1 text-xs ${active ? 'text-[var(--text)]' : 'text-[var(--text-muted)]'}`}
              >
                {KindIcon && (
                  <span data-testid={`tab-kind-${t.id}`} className="shrink-0">
                    <KindIcon className="h-3 w-3" />
                  </span>
                )}
                {status && <StatusWord status={status} left={chat?.head?.agentStatus?.left} testId={`tab-status-${t.id}`} />}
                {pane === undefined && paneState.pinned.some((i) => paneState.panes[i] === t.id) && (
                  <span data-testid={`tab-pinned-${t.id}`} className="shrink-0" title="Pinned">
                    <PinIcon filled className="h-3 w-3" />
                  </span>
                )}
                {appLine ? (
                  <span className="flex min-w-0 flex-col text-left leading-tight">
                    {/* Kept out of the tab's accessible name, which stays its title. */}
                    <span data-testid={`tab-app-${t.id}`} aria-hidden="true" className="truncate text-[0.625rem] text-[var(--text-faint)]">
                      {t.app ?? ' '}
                    </span>
                    <span className="truncate">{t.title}</span>
                  </span>
                ) : (
                  <span className="truncate">{t.title}</span>
                )}
                <ReadOnlyChip chat={chats.find((c) => c.id === t.id)} />
                {multi && pane === undefined && inPane !== -1 && (
                  <span data-testid={`tab-pane-${t.id}`} className="shrink-0 rounded bg-[var(--bg-sunken)] px-1 text-[0.65rem] tabular-nums" aria-label={`in pane ${inPane + 1}`}>
                    {inPane + 1}
                  </span>
                )}
              </button>
              )}
              {!t.preview && (
              <button
                type="button"
                aria-label={`Close tab ${t.title}`}
                title={
                  inSet
                    ? 'Take out of this set'
                    : parseProjectTab(t.id) !== null
                    ? 'Close tab (the project stays in the sidebar)'
                    : parseAppTab(t.id) !== null
                      ? 'Close tab (the app stays in the sidebar)'
                      : isAllAppsTab(t.id)
                        ? 'Close tab (All apps stays in the sidebar)'
                        : 'Close tab (the chat stays in the sidebar)'
                }
                onClick={() => closeTabs([t.id])}
                className="mr-1 shrink-0 rounded px-1 text-xs text-[var(--text-muted)] opacity-60 hover:bg-[var(--bg-sunken)] hover:opacity-100 focus-visible:opacity-100"
              >
                ✕
              </button>
              )}
            </div>
          );
        })}
        {tabMenu && (
          <Menu
            label="Tab actions"
            position={{ x: tabMenu.x, y: tabMenu.y }}
            items={[
              ...tabStripItems(tabMenu.id),
              ...(inSet || WINDOW_ROLE !== 'main' ? [] : [{ id: 'save-set', label: 'Save these tabs as a set', onSelect: saveTabsAsSet }]),
            ]}
            onClose={(reason) => {
              setTabMenu(null);
              if (reason === 'dismiss') tabRefs.current.get(tabMenu.id)?.focus();
            }}
          />
        )}
        {tabs.length === 0 && (
          <span className="truncate px-2 pb-1 text-xs text-[var(--text-faint)]">
            {pane !== undefined
              ? 'Empty: pick a chat, or drag a tab here'
              : inSet
                ? 'Press + to add a chat to this set.'
                : leading
                  ? 'OtherBench'
                  : 'Right-click a chat and choose Open in new tab, or drag one here.'}
          </span>
        )}
        {inSet && (
          <button type="button" aria-label="Add a chat to this set" title="Add a chat to this set (Ctrl+K)" onClick={openQuickFind} className="shrink-0 rounded px-2 py-1 text-sm text-[var(--text-muted)] hover:bg-[var(--bg-sunken)] hover:text-[var(--text)]">
            +
          </button>
        )}
      </div>
      {trailing && <div className="mb-1 flex shrink-0 items-center gap-0.5">{trailing}</div>}
      {!narrow && layoutPicker && (
        // The picker is the whole chat area's, not its pane's: using it doesn't focus the pane it sits over.
        <div className="mb-1 flex shrink-0 items-center" data-no-pane-focus="">
          <button
            ref={layoutButton}
            type="button"
            aria-label={`Layout: ${currentLayout.label}`}
            aria-haspopup="menu"
            aria-expanded={layoutMenu !== null}
            title="Layout"
            // Keep the open menu's outside-click handler from closing it first, so the button toggles.
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              if (layoutMenu) {
                setLayoutMenu(null);
                return;
              }
              const r = e.currentTarget.getBoundingClientRect();
              setLayoutMenu({ x: r.left, y: r.bottom });
            }}
            className="flex items-center gap-1 rounded px-1.5 py-1 text-[var(--text-muted)] hover:bg-[var(--bg-sunken)] hover:text-[var(--text)]"
          >
            <LayoutIcon layout={currentLayout.id} />
            <span aria-hidden="true" className="text-xs leading-none">
              ▾
            </span>
          </button>
          {layoutMenu && (
            <Menu
              label="Layout"
              position={layoutMenu}
              items={LAYOUTS.map((l) => ({ id: l.id, label: l.label, checked: paneState.layout === l.id, onSelect: () => setLayout(l.id) }))}
              onClose={(reason) => {
                setLayoutMenu(null);
                // A click elsewhere keeps focus where the user put it.
                if (reason !== 'pointer') layoutButton.current?.focus();
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}
