import { useEffect } from 'react';
import { useOtherBenchStore } from '../../state/store.js';
import { showsCodePanel } from '../panelOwner.js';

/**
 * VS Code's terminal keys, where the Code panel shows (spec 2026-10-21-code-terminal-design, "Keys"): Ctrl+` opens the Code
 * panel on the Terminal tab and focuses the terminal (the tab starts one if the app has none); Ctrl+Shift+` opens a
 * new one. Matched on the physical key, so a keyboard layout with another character there still works.
 */
export function useTerminalShortcuts(): void {
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent): void {
      if (e.code !== 'Backquote' || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      const state = useOtherBenchStore.getState();
      if (!showsCodePanel(state)) return;
      const { setCodePanelTab, setInspectorCollapsed, requestTerminal } = state;
      e.preventDefault();
      setCodePanelTab('terminal');
      setInspectorCollapsed(false);
      requestTerminal(e.shiftKey ? 'new' : 'focus');
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);
}
