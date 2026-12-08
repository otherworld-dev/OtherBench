import { useEffect } from 'react';
import { useOtherBenchStore } from '../../state/store.js';
import { showsCodePanel } from '../panelOwner.js';

/**
 * VS Code's terminal keys, where the Code panel shows (spec 2026-10-21-code-terminal-design, "Keys"): Ctrl+` shows
 * the terminal where it lives and focuses it (the tab starts one if the app has none); Ctrl+Shift+` opens a new one.
 * In the panel that is a half showing Terminal, the top one unless one already does, with the panel expanded; under
 * the chat it opens that strip and leaves the panel alone (spec 2026-12-08-terminal-placement-design). Matched on the
 * physical key, so a keyboard layout with another character there still works.
 */
export function useTerminalShortcuts(): void {
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent): void {
      if (e.code !== 'Backquote' || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      const state = useOtherBenchStore.getState();
      if (!showsCodePanel(state)) return;
      const { showTerminal, setInspectorCollapsed, requestTerminal } = state;
      e.preventDefault();
      showTerminal();
      if (state.codePanelLayout.terminal === 'panel') setInspectorCollapsed(false);
      requestTerminal(e.shiftKey ? 'new' : 'focus');
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);
}
