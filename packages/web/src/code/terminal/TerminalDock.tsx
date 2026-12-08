import { useRef, type JSX } from 'react';
import { RowResizer } from '../../panes/RowResizer.js';
import { clampDockHeight, DEFAULT_CODE_PANEL_LAYOUT, DOCK_HEIGHT_MAX, DOCK_HEIGHT_MIN } from '../../state/codePanelLayout.js';
import { useOtherBenchStore } from '../../state/store.js';
import { panelApp, showsCodePanel } from '../panelOwner.js';
import { useTerminalStatus } from './status.js';
import { TerminalTab } from './TerminalTab.js';

/** How far one arrow-key press on the drag bar moves the strip's edge, in rem. */
const HEIGHT_STEP = 1;
/** The most of the chat column the strip takes. */
const MAX_SHARE = 0.7;

/** Pixels per rem right now (the text size setting changes it). */
function remPx(): number {
  return Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}

/**
 * The terminal strip under the chat (spec 2026-12-08-terminal-placement-design): the focused pane's app's
 * terminals, below the chat panes and their message boxes, across the whole chat area. Shown only in Code mode,
 * where this server has terminals, while the terminal lives here (`codePanelLayout.terminal === 'chat'`). Hidden, it
 * is a one-line "Terminal" bar that opens it again. Its top edge drags (up is taller); its height is in rem and never
 * more than 70% of the column, which drags and keys start from, so there is no dead zone past the cap.
 */
export function TerminalDock(): JSX.Element | null {
  const codePanel = useOtherBenchStore(showsCodePanel);
  const layout = useOtherBenchStore((s) => s.codePanelLayout);
  const setLayout = useOtherBenchStore((s) => s.setCodePanelLayout);
  const activeChatId = useOtherBenchStore((s) => s.activeChatId);
  const chats = useOtherBenchStore((s) => s.chats);
  const apps = useOtherBenchStore((s) => s.apps);
  const terminals = useTerminalStatus()?.available === true;
  const sectionRef = useRef<HTMLElement>(null);
  const start = useRef(layout.dockHeight);

  if (!codePanel || !terminals || layout.terminal !== 'chat') return null;
  if (!layout.dockOpen) {
    return (
      <button
        type="button"
        data-testid="terminal-dock-bar"
        onClick={() => setLayout({ dockOpen: true })}
        aria-label="Show terminal"
        title="Show terminal (Ctrl+`)"
        className="shrink-0 border-t border-[var(--border)] bg-[var(--bg-raised)] px-3 py-0.5 text-left text-xs text-[var(--text-muted)] hover:text-[var(--text)]"
      >
        ▴ Terminal
      </button>
    );
  }
  const { app, appId } = panelApp(activeChatId, chats, apps);
  const hide = (): void => setLayout({ dockOpen: false });
  /** The height on screen: the saved one, capped at 70% of the column (unknown before layout, as in jsdom). */
  const shown = (): number => {
    const column = sectionRef.current?.parentElement?.clientHeight ?? 0;
    return column > 0 ? Math.min(layout.dockHeight, (column * MAX_SHARE) / remPx()) : layout.dockHeight;
  };

  return (
    <section
      ref={sectionRef}
      aria-label="Terminal"
      data-testid="terminal-dock"
      className="flex max-h-[70%] min-h-0 shrink-0 flex-col bg-[var(--bg-raised)]"
      style={{ height: `${layout.dockHeight}rem` }}
    >
      <RowResizer
        label="Resize terminal"
        valueNow={layout.dockHeight}
        min={DOCK_HEIGHT_MIN}
        max={DOCK_HEIGHT_MAX}
        onDragStart={() => {
          start.current = shown();
        }}
        onDrag={(dy) => setLayout({ dockHeight: clampDockHeight(start.current - dy / remPx()) })}
        onStep={(dir) => setLayout({ dockHeight: clampDockHeight(shown() - dir * HEIGHT_STEP) })}
        onReset={() => setLayout({ dockHeight: DEFAULT_CODE_PANEL_LAYOUT.dockHeight })}
      />
      <div className="min-h-0 flex-1">
        {app ? (
          <TerminalTab key={app.id} app={app} place="chat" onHide={hide} />
        ) : (
          <div className="flex items-center justify-between gap-2 px-3 py-2 text-sm text-[var(--text-faint)]">
            <span data-testid="terminal-dock-empty">{appId !== null ? "This chat's app isn't loaded." : 'Pick an app or a chat'}</span>
            <button type="button" aria-label="Hide terminal" onClick={hide} className="px-1 text-xs text-[var(--text-muted)] hover:text-[var(--text)]">
              ✕
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
