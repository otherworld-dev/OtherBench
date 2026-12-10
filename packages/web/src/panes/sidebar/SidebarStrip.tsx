import type { JSX, ReactNode } from 'react';
import { SidebarIcon } from '../../components/icons.js';
import { PHONE_BREAKPOINT, useMediaQuery } from '../../lib/useMediaQuery.js';
import { useOtherBenchStore } from '../../state/store.js';

/** The tooltip names the shortcut (usePaneShortcuts). */
const SHORTCUT = 'Ctrl+B';

/** Folds the sidebar to its slim strip. Not on a phone, where the sidebar is a drawer already. */
export function SidebarCollapseButton(): JSX.Element | null {
  const setSidebarCollapsed = useOtherBenchStore((s) => s.setSidebarCollapsed);
  const isPhone = useMediaQuery(PHONE_BREAKPOINT);
  if (isPhone) return null;
  return (
    <button
      type="button"
      data-testid="sidebar-collapse"
      aria-label="Collapse sidebar"
      aria-expanded={true}
      title={`Collapse sidebar (${SHORTCUT})`}
      onClick={() => setSidebarCollapsed(true)}
      className="btn shrink-0 px-1.5"
    >
      <SidebarIcon />
    </button>
  );
}

/**
 * The collapsed sidebar: a slim strip like the Inspector's, with the button that brings the sidebar back at the
 * top, the strip itself as a bigger target, and the app-level buttons (Settings, Usage, ...) kept at the bottom
 * so nothing is out of reach while it is folded.
 */
export function SidebarStrip({ footer }: { footer?: ReactNode }): JSX.Element {
  const setSidebarCollapsed = useOtherBenchStore((s) => s.setSidebarCollapsed);
  const expand = (): void => setSidebarCollapsed(false);
  return (
    <nav
      aria-label="Collapsed sidebar"
      data-testid="sidebar-strip"
      className="flex h-full w-9 flex-col items-center gap-1 border-r border-[var(--border)] bg-[var(--bg-raised)] py-2"
    >
      <button
        type="button"
        aria-label="Expand sidebar"
        aria-expanded={false}
        title={`Expand sidebar (${SHORTCUT})`}
        onClick={expand}
        className="btn px-2 py-1.5"
      >
        <SidebarIcon />
      </button>
      {/* The rest of the strip opens it too; it is a mouse target only, the button above is the keyboard's. */}
      <button
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        onClick={expand}
        className="flex w-full flex-1 items-center justify-center text-[var(--text-muted)] hover:text-[var(--text)]"
      >
        <span className="[writing-mode:vertical-rl] text-xs tracking-wide">Chats</span>
      </button>
      {footer && <div className="flex flex-col items-center gap-1">{footer}</div>}
    </nav>
  );
}
