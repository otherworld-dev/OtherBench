import { useState, type JSX } from 'react';
import { InlineNameInput } from '../../components/InlineNameInput.js';
import { Menu } from '../../components/Menu.js';
import { StatusWord } from '../../components/StatusWord.js';
import { toast } from '../../lib/toasts.js';
import { chatStatus, type ChatActivity } from '../../state/chatStatus.js';
import { openChatFromClick } from '../../state/openChatFromClick.js';
import { tabOwnerName, tabTitle } from '../../state/openTabs.js';
import { isChatTab } from '../../state/projectTab.js';
import { useOtherBenchStore } from '../../state/store.js';
import { requestTabMenu } from '../../state/tabMenu.js';
import { setPlace, TAB_SET_NAME_MAX, type TabSet } from '../../state/tabSets.js';
import { isContextMenuKey, positionIn, type DropPosition } from './ChatRow.js';

/** `dataTransfer` type a dragged set carries; its value is the set id. */
export const SET_DRAG_MIME = 'application/x-otherbench-tab-set';

/**
 * The sidebar in Sets (spec 2026-12-02-tab-sets-design): a line per set with how many of its chats need the user and
 * whether one is running, and under the open set its tabs, each with the app or project it lives in.
 */
export function SetsList({ activity, now, needsYouIds }: {
  activity: ChatActivity;
  now: number;
  needsYouIds: ReadonlySet<string>;
}): JSX.Element {
  const sets = useOtherBenchStore((s) => s.tabSets);
  const renamingId = useOtherBenchStore((s) => s.renamingTabSet);
  const setRenamingId = useOtherBenchStore((s) => s.setRenamingTabSet);
  const mode = useOtherBenchStore((s) => s.mode);
  const paneState = useOtherBenchStore((s) => s.paneState);
  const awayPanes = useOtherBenchStore((s) => s.awayPanes);
  const activeChatId = useOtherBenchStore((s) => s.activeChatId);
  const chats = useOtherBenchStore((s) => s.chats);
  const projects = useOtherBenchStore((s) => s.projects);
  const projectsLoaded = useOtherBenchStore((s) => s.projectsLoaded);
  const apps = useOtherBenchStore((s) => s.apps);
  const appsLoaded = useOtherBenchStore((s) => s.appsLoaded);
  const setMode = useOtherBenchStore((s) => s.setMode);
  const setActiveChatId = useOtherBenchStore((s) => s.setActiveChatId);
  const renameTabSet = useOtherBenchStore((s) => s.renameTabSet);
  const duplicateTabSet = useOtherBenchStore((s) => s.duplicateTabSet);
  const moveTabSet = useOtherBenchStore((s) => s.moveTabSet);
  const dropTabSet = useOtherBenchStore((s) => s.dropTabSet);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; position: DropPosition } | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const names = { chats, projects, projectsLoaded, apps, appsLoaded };

  const focusSet = (id: string): void => void setTimeout(() => document.querySelector<HTMLElement>(`[data-set-row="${id}"]`)?.focus(), 0);
  const tabsOf = (set: TabSet): readonly string[] => (setPlace(set.id) === mode ? paneState.tabs : (awayPanes[setPlace(set.id)]?.tabs ?? []));

  function remove(set: TabSet): void {
    const undo = useOtherBenchStore.getState().deleteTabSet(set.id);
    toast({ text: `Deleted ${set.name}. Its chats are untouched.`, tone: 'ok', action: { label: 'Undo', run: undo } });
  }

  const menuIndex = menu ? sets.findIndex((s) => s.id === menu.id) : -1;
  const menuSet = sets[menuIndex];

  return (
    <div data-testid="sets-list">
      <ul>
        {sets.map((set) => {
          const open = setPlace(set.id) === mode;
          const members = tabsOf(set);
          const waiting = members.filter((id) => needsYouIds.has(id)).length;
          const running = members.some((id) => activity.working.has(id));
          return (
            <li
              key={set.id}
              data-testid={`set-${set.id}`}
              data-drop-position={drop?.id === set.id ? drop.position : undefined}
              onDragOver={(e) => {
                if (!Array.from(e.dataTransfer.types).includes(SET_DRAG_MIME) || draggingId === set.id) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                const position = positionIn(e);
                if (drop?.id !== set.id || drop.position !== position) setDrop({ id: set.id, position });
              }}
              onDragLeave={(e) => {
                if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
                setDrop((now) => (now?.id === set.id ? null : now));
              }}
              onDrop={(e) => {
                const dragged = e.dataTransfer.getData(SET_DRAG_MIME);
                setDrop(null);
                if (dragged === '') return;
                e.preventDefault();
                dropTabSet(dragged, set.id, positionIn(e));
              }}
              className={drop?.id !== set.id ? '' : drop.position === 'before' ? 'shadow-[inset_0_2px_0_var(--accent)]' : 'shadow-[inset_0_-2px_0_var(--accent)]'}
            >
              {renamingId === set.id ? (
                <div className="px-2 py-1">
                  <InlineNameInput
                    initial={set.name}
                    label="Set name"
                    maxLength={TAB_SET_NAME_MAX}
                    onCommit={(name) => {
                      renameTabSet(set.id, name);
                      setRenamingId(null);
                      focusSet(set.id);
                    }}
                    onCancel={() => {
                      setRenamingId(null);
                      focusSet(set.id);
                    }}
                  />
                </div>
              ) : (
                <div className={`group flex items-center rounded ${open ? 'bg-[var(--bg)] shadow-[inset_2px_0_0_var(--accent)]' : 'hover:bg-[var(--bg-sunken)]'}`}>
                  <button
                    type="button"
                    data-set-row={set.id}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData(SET_DRAG_MIME, set.id);
                      e.dataTransfer.effectAllowed = 'move';
                      setDraggingId(set.id);
                    }}
                    onDragEnd={() => {
                      setDraggingId(null);
                      setDrop(null);
                    }}
                    data-row-main={members.length > 0 ? '' : undefined}
                    aria-current={open ? 'true' : undefined}
                    onClick={() => setMode(setPlace(set.id))}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenu({ id: set.id, x: e.clientX, y: e.clientY });
                    }}
                    onKeyDown={(e) => {
                      if (!isContextMenuKey(e)) return;
                      e.preventDefault();
                      const r = e.currentTarget.getBoundingClientRect();
                      setMenu({ id: set.id, x: r.left + 16, y: r.bottom });
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1 text-left text-sm"
                  >
                    <span className="min-w-0 flex-1 truncate">{set.name}</span>
                    {running && (
                      <span className="shrink-0 text-xs text-[var(--text-faint)]" title="A chat in it is replying">
                        Replying
                      </span>
                    )}
                    {waiting > 0 && (
                      <span data-testid={`set-waiting-${set.id}`} title={`${waiting} waiting on you`} className="shrink-0 rounded-full bg-[var(--accent)] px-1.5 text-[0.65rem] tabular-nums text-[var(--bg)]">
                        {waiting}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    aria-label={`Actions for ${set.name}`}
                    aria-haspopup="menu"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      setMenu(menu ? null : { id: set.id, x: r.left, y: r.bottom });
                    }}
                    className="shrink-0 rounded px-1.5 text-[var(--text-muted)] opacity-0 hover:text-[var(--text)] focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
                  >
                    ⋯
                  </button>
                </div>
              )}
              {open && (
                <ul className="mb-1">
                  {members.map((id) => {
                    const title = tabTitle(id, names);
                    if (title === null) return null;
                    const chat = isChatTab(id) ? chats.find((c) => c.id === id) : undefined;
                    // As in the tab strip: an archived chat waits out of sight, unless it is on show.
                    if (chat && chat.archivedAt !== null && !paneState.panes.includes(id)) return null;
                    const status = chat ? chatStatus(chat, activity, now) : null;
                    const owner = tabOwnerName(id, names);
                    return (
                      <li key={id}>
                        <button
                          type="button"
                          data-testid={`set-member-${id}`}
                          data-row-main=""
                          aria-current={id === activeChatId ? 'true' : undefined}
                          onClick={(e) => (chat ? openChatFromClick(id, e) : setActiveChatId(id))}
                          onContextMenu={(e) => {
                            if (!chat) return;
                            e.preventDefault();
                            requestTabMenu(id, { x: e.clientX, y: e.clientY });
                          }}
                          onKeyDown={(e) => {
                            if (!chat || !isContextMenuKey(e)) return;
                            e.preventDefault();
                            const r = e.currentTarget.getBoundingClientRect();
                            requestTabMenu(id, { x: r.left + 16, y: r.bottom });
                          }}
                          className={`flex w-full items-center gap-2 rounded py-1 pl-5 pr-2 text-left text-sm ${id === activeChatId ? 'bg-[var(--bg-sunken)]' : 'hover:bg-[var(--bg-sunken)]'}`}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">{title}</span>
                            {owner !== '' && <span className="block truncate text-xs text-[var(--text-faint)]">{owner}</span>}
                          </span>
                          {status && <StatusWord status={status} left={chat?.head?.agentStatus?.left} testId={`set-member-status-${id}`} />}
                        </button>
                      </li>
                    );
                  })}
                  {members.length === 0 && <li className="px-5 py-1 text-xs text-[var(--text-faint)]">
                      <span className="phone-hide">Empty. Press + above the chat area, or Ctrl+K, to add a chat.</span>
                      {/* A phone has no Ctrl+K: the search box above adds a chat to the set. */}
                      <span className="phone-show hidden">Empty. Search above to add a chat.</span>
                    </li>}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
      {menu && menuSet && (
        <Menu
          label="Set actions"
          position={menu}
          items={[
            { id: 'rename', label: 'Rename', onSelect: () => setRenamingId(menuSet.id) },
            { id: 'duplicate', label: 'Duplicate', onSelect: () => duplicateTabSet(menuSet.id) },
            { id: 'up', label: 'Move up', disabled: menuIndex === 0, onSelect: () => moveTabSet(menuSet.id, -1) },
            { id: 'down', label: 'Move down', disabled: menuIndex === sets.length - 1, onSelect: () => moveTabSet(menuSet.id, 1) },
            { id: 'delete', label: 'Delete set', danger: true, onSelect: () => remove(menuSet) },
          ]}
          onClose={(reason) => {
            setMenu(null);
            if (reason === 'dismiss') focusSet(menu.id);
          }}
        />
      )}
    </div>
  );
}
