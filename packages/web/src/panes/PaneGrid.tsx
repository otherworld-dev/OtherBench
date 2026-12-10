import { Fragment, useState, type DragEvent, type JSX } from 'react';
import { projectDisplayNameById } from '@otherbench/core/domain/projects.js';
import { AllAppsPage } from '../code/AllAppsPage.js';
import { AppHome } from '../code/AppHome.js';
import { ErrorBoundary } from '../components/ErrorBoundary.js';
import { PinIcon } from '../components/icons.js';
import { tabTintStyle } from '../components/tabStyles.js';
import { isAllAppsTab } from '../state/allAppsTab.js';
import { parseAppTab } from '../state/appTab.js';
import { cornerPane, defaultSizes, LAYOUT_TREES, splitKey, type Layout, type SplitNode } from '../state/panes.js';
import { isChatTab, parseProjectTab } from '../state/projectTab.js';
import { useOtherBenchStore } from '../state/store.js';
import { tabTint } from '../state/tabTint.js';
import { useChatSync } from '../state/useChatSync.js';
import { CHAT_DRAG_MIME } from './sidebar/ChatRow.js';
import { Splitter } from './Splitter.js';
import { TabBar, TAB_DRAG_MIME } from './TabBar.js';
import { Thread } from './Thread.js';
import { isViewTab, itemName, parseViewTab } from '../viewer/items.js';
import { ViewerTab } from '../viewer/ViewerTab.js';
import { ProjectHome } from '../views/ProjectHome.js';

interface PaneProps {
  index: number;
  chatId: string | null;
  focused: boolean;
  /** The layout has more than one pane: show a header, accept drops. */
  multi: boolean;
  maximised: boolean;
  pinned: boolean;
  /** This pane's strip holds the layout picker (the top-right pane). */
  layoutPicker: boolean;
}

/** One pane: its own live connection to its chat, and a full thread with its own message box. */
function Pane({ index, chatId, focused, multi, maximised, pinned, layoutPicker }: PaneProps): JSX.Element {
  // A viewer item popped out into its own tab (Deck #826), or a project's home page, holds the pane instead of a chat.
  const view = isViewTab(chatId) ? parseViewTab(chatId) : null;
  const projectId = parseProjectTab(chatId);
  const projectName = useOtherBenchStore((s) =>
    projectId === null ? null : (projectDisplayNameById(s.projects, projectId) ?? (s.projectsLoaded ? 'Missing project' : 'Loading…'))
  );
  // An app's home (spec 2026-10-20-code-tab-design), named the same way.
  const appId = parseAppTab(chatId);
  const appName = useOtherBenchStore((s) => (appId === null ? null : (s.apps.find((a) => a.id === appId)?.name ?? (s.appsLoaded ? 'Missing app' : 'Loading…'))));
  const allApps = isAllAppsTab(chatId);
  const chat = useOtherBenchStore((s) => (isChatTab(chatId) ? (s.chats.find((c) => c.id === chatId) ?? null) : null));
  const focusPane = useOtherBenchStore((s) => s.focusPane);
  const placeChat = useOtherBenchStore((s) => s.placeChat);
  const togglePanePin = useOtherBenchStore((s) => s.togglePanePin);
  const toggleMaximised = useOtherBenchStore((s) => s.toggleMaximised);
  const [dropActive, setDropActive] = useState(false);
  // The pane is washed in the tint its tab has (spec 2026-11-29-pane-tints-design), so chats side by side tell apart.
  const tint = chatId === null ? null : tabTint(chatId, chat ? [chat] : []);
  useChatSync(isChatTab(chatId) ? chatId : null, focused);

  const carriesChat = (e: DragEvent): boolean => {
    const types = Array.from(e.dataTransfer.types);
    return types.includes(CHAT_DRAG_MIME) || types.includes(TAB_DRAG_MIME);
  };

  return (
    <div
      data-testid={`pane-${index}`}
      data-focused={focused ? 'true' : undefined}
      data-tint={tint ?? undefined}
      style={tabTintStyle(tint)}
      // Clicking or tabbing anywhere into a pane makes its chat the active one.
      onMouseDownCapture={(e) => {
        if (!inPaneFocusExempt(e.target)) focusPane(index);
      }}
      onFocusCapture={(e) => {
        if (!inPaneFocusExempt(e.target)) focusPane(index);
      }}
      onDragOver={(e) => {
        if (!multi || !carriesChat(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (!dropActive) setDropActive(true);
      }}
      onDragLeave={(e) => {
        if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
        setDropActive(false);
      }}
      onDrop={(e) => {
        setDropActive(false);
        const id = e.dataTransfer.getData(TAB_DRAG_MIME) || e.dataTransfer.getData(CHAT_DRAG_MIME);
        if (!multi || !id) return;
        e.preventDefault();
        placeChat(index, id);
      }}
      className={`flex h-full min-h-0 w-full min-w-0 flex-col ${multi ? 'border border-[var(--border)]' : ''} ${
        multi && focused ? 'border-[var(--accent)]' : ''
      } ${dropActive ? 'ring-2 ring-inset ring-[var(--accent)]' : ''} ${tint !== null ? 'pane-tinted' : ''}`}
    >
      {multi && (
        // The pane's own strip of tabs (spec 2026-12-10-pane-tabs-design); a double-click on its empty part maximises.
        <div
          aria-label={`Pane ${index + 1}: ${view ? itemName(view.item) : (projectName ?? appName ?? (allApps ? 'All apps' : null) ?? chat?.title ?? 'empty')}`}
          role="group"
          onDoubleClick={(e) => {
            if (e.target instanceof Element && e.target.closest('[role="tab"], button, input, [data-preview]') !== null) return;
            toggleMaximised();
          }}
        >
          <TabBar
            narrow={false}
            pane={index}
            layoutPicker={layoutPicker}
            trailing={
              <>
          <button
            type="button"
            aria-label={pinned ? 'Unpin pane' : 'Pin pane'}
            aria-pressed={pinned}
            disabled={chatId === null}
            title={pinned ? 'Unpin: chats opened from elsewhere can replace this one again' : 'Pin: chats opened from elsewhere go to another pane, even after you click in here'}
            onClick={() => togglePanePin(index)}
            className={`shrink-0 rounded px-1 py-0.5 hover:bg-[var(--bg-sunken)] hover:text-[var(--text)] disabled:opacity-40 disabled:hover:bg-transparent ${
              pinned ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]'
            }`}
          >
            <PinIcon filled={pinned} className="h-3 w-3" />
          </button>
          <button
            type="button"
            aria-label={maximised ? 'Restore pane' : 'Maximise pane'}
            aria-pressed={maximised}
            title={maximised ? 'Restore the layout (Ctrl+Shift+Enter)' : 'Fill the chat area with this pane (Ctrl+Shift+Enter)'}
            onClick={() => {
              focusPane(index);
              toggleMaximised();
            }}
            className="shrink-0 rounded px-1 text-[var(--text-muted)] hover:bg-[var(--bg-sunken)] hover:text-[var(--text)]"
          >
            <span aria-hidden="true">{maximised ? '⤡' : '⤢'}</span>
          </button>
              </>
            }
          />
        </div>
      )}
      {/* A pane that can't be drawn leaves the others, and its own header, up; another chat in it is tried afresh. */}
      <ErrorBoundary what={isChatTab(chatId) ? 'this chat' : 'this pane'} resetKey={chatId}>
        {isViewTab(chatId) ? <ViewerTab tabId={chatId} /> : projectId !== null ? (
          <ProjectHome projectId={projectId} />
        ) : appId !== null ? (
          <AppHome appId={appId} />
        ) : allApps ? (
          <AllAppsPage />
        ) : (
          <Thread chat={chat} />
        )}
      </ErrorBoundary>
    </div>
  );
}

/** A control that belongs to the whole chat area (the layout picker in a pane's strip), so it leaves pane focus alone. */
function inPaneFocusExempt(target: EventTarget): boolean {
  return target instanceof Element && target.closest('[data-no-pane-focus]') !== null;
}

function containsPane(node: SplitNode, index: number): boolean {
  return 'split' in node ? node.children.some((c) => containsPane(c, index)) : node.pane === index;
}

interface SplitProps {
  layout: Layout;
  node: SplitNode;
  renderPane: (index: number) => JSX.Element;
  /** Show only this pane (maximised, or a narrow window); the rest stay mounted but hidden, so nothing reconnects or loses a draft. */
  only: number | null;
}

/** A split from the layout tree: its children side by side or stacked, with a draggable divider between each pair. */
function Split({ layout, node, renderPane, only }: SplitProps): JSX.Element {
  const stored = useOtherBenchStore((s) => ('split' in node ? s.paneState.sizes[splitKey(layout, node.id)] : undefined));
  const setSplitSizes = useOtherBenchStore((s) => s.setSplitSizes);
  const [dragging, setDragging] = useState<number[] | null>(null);
  if (!('split' in node)) return renderPane(node.pane);

  const key = splitKey(layout, node.id);
  const start = defaultSizes(layout, node.id, node.children.length);
  const sizes = dragging ?? (stored && stored.length === node.children.length ? stored : start);

  return (
    <div className={`flex h-full min-h-0 w-full min-w-0 ${node.split === 'row' ? 'flex-row' : 'flex-col'}`} data-split={node.id}>
      {node.children.map((child, i) => (
        <Fragment key={i}>
          {i > 0 && only === null && (
            <Splitter
              direction={node.split}
              sizes={sizes}
              index={i - 1}
              onResize={setDragging}
              onCommit={(next) => {
                setDragging(null);
                setSplitSizes(key, next);
              }}
              onReset={() => {
                setDragging(null);
                setSplitSizes(key, start);
              }}
            />
          )}
          <div
            className="min-h-0 min-w-0"
            style={only !== null && !containsPane(child, only) ? { display: 'none' } : { flex: only === null ? `${sizes[i] ?? 1} 1 0` : '1 1 0' }}
          >
            <Split layout={layout} node={child} renderPane={renderPane} only={only} />
          </div>
        </Fragment>
      ))}
    </div>
  );
}

/**
 * The chat area (#824): the chosen layout's panes, each a full chat, split by
 * draggable dividers whose sizes are remembered per layout. The focused pane's
 * chat is the active one, so the Inspector and the sidebar highlight follow
 * it. A maximised pane, or a narrow window, shows just the focused pane.
 */
export function PaneGrid({ narrow }: { narrow: boolean }): JSX.Element {
  const paneState = useOtherBenchStore((s) => s.paneState);
  const activeChatId = useOtherBenchStore((s) => s.activeChatId);
  const multi = !narrow && paneState.panes.length > 1;
  const solo = narrow || paneState.maximised;

  const renderPane = (i: number): JSX.Element => (
    <Pane
      key={i}
      index={i}
      chatId={i === paneState.focusedPane ? activeChatId : (paneState.panes[i] ?? null)}
      focused={i === paneState.focusedPane}
      multi={multi}
      maximised={multi && paneState.maximised}
      pinned={paneState.pinned.includes(i)}
      // Maximised, only the focused pane is in sight, so it holds the picker.
      layoutPicker={paneState.maximised ? i === paneState.focusedPane : i === cornerPane(paneState.layout)}
    />
  );

  return (
    <main className={`flex h-full min-h-0 min-w-0 flex-1 ${multi && !solo ? 'p-1' : ''}`}>
      <Split layout={paneState.layout} node={LAYOUT_TREES[paneState.layout]} renderPane={renderPane} only={solo ? paneState.focusedPane : null} />
    </main>
  );
}
