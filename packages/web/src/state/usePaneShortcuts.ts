import { useEffect } from 'react';
import { paneTabs } from './panes.js';
import { useOtherBenchStore } from './store.js';

/**
 * Keyboard for tabs and panes (#824):
 *  - Ctrl+1..4 (or Alt+1..4, which a browser leaves alone) focuses that pane.
 *  - Ctrl+Tab / Ctrl+Shift+Tab moves to the next / previous tab: of the focused
 *    pane's strip when each pane has its own. A browser keeps Ctrl+Tab for its
 *    own tabs; the desktop app gets it.
 *  - Ctrl+Shift+Enter maximises the focused pane, or puts it back.
 *  - Ctrl+B folds the sidebar to its strip, or brings it back (not in a terminal, where it is the shell's).
 * Pane shortcuts do nothing in a narrow window, which shows one pane.
 */
export function usePaneShortcuts(narrow: boolean): void {
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent): void {
      const { paneState, activeChatId, focusPane, setActiveChatId, placeChat, toggleMaximised, sidebarCollapsed, setSidebarCollapsed } =
        useOtherBenchStore.getState();
      const ctrl = e.ctrlKey || e.metaKey;

      if (ctrl && !e.shiftKey && !e.altKey && e.code === 'KeyB') {
        if (e.target instanceof Element && e.target.closest('[data-terminal]') !== null) return;
        e.preventDefault();
        setSidebarCollapsed(!sidebarCollapsed);
        return;
      }

      if (ctrl && e.key === 'Tab') {
        const strips = !narrow && paneState.panes.length > 1;
        const tabs = strips ? paneTabs(paneState, paneState.focusedPane) : paneState.tabs;
        if (tabs.length === 0) return;
        e.preventDefault();
        const at = activeChatId ? tabs.indexOf(activeChatId) : -1;
        const step = e.shiftKey ? -1 : 1;
        const next = at === -1 ? (e.shiftKey ? tabs.length - 1 : 0) : (at + step + tabs.length) % tabs.length;
        // In its own strip a tab shows in the focused pane, pinned or not.
        if (strips) placeChat(paneState.focusedPane, tabs[next]!);
        else setActiveChatId(tabs[next]!);
        return;
      }

      if (narrow) return;

      // In a Code tab terminal, Alt+digit (readline's argument keys) and Ctrl+Shift+Enter belong to the shell
      // (spec 2026-10-21-code-terminal-design, "Keys"); Ctrl+Tab and Ctrl+digit still work, as in VS Code.
      const inTerminal = e.target instanceof Element && e.target.closest('[data-terminal]') !== null;

      if (ctrl && e.shiftKey && !e.altKey && e.key === 'Enter') {
        if (inTerminal) return;
        if (paneState.panes.length < 2) return;
        e.preventDefault();
        toggleMaximised();
        return;
      }

      const digit = /^Digit([1-9])$/.exec(e.code)?.[1];
      if (digit && !e.shiftKey && (ctrl !== e.altKey) && !(e.altKey && inTerminal)) {
        const index = Number(digit) - 1;
        if (index >= paneState.panes.length || paneState.panes.length < 2) return;
        e.preventDefault();
        focusPane(index);
      }
    }
    // Capture, so the message box's own Enter handling never sees Ctrl+Shift+Enter.
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [narrow]);
}
