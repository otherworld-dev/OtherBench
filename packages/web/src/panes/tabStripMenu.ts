import type { MenuItem } from '../components/Menu.js';
import { onPhone } from '../lib/useMediaQuery.js';
import { closeTabs } from '../state/closeTabs.js';
import { paneTabs, tabMoves, tabPane, type Direction } from '../state/panes.js';
import { phoneTabs } from '../state/phoneTabsModel.js';
import { useOtherBenchStore } from '../state/store.js';

const MOVE_LABELS: Record<Direction, string> = { left: 'Move left', right: 'Move right', up: 'Move up', down: 'Move down' };

/** The tabs "Close other tabs" closes: the others in the tab's own pane when there are several panes, else every other tab. On a phone, the rest of its Tabs screen. */
export function otherTabs(id: string): string[] {
  const state = useOtherBenchStore.getState();
  if (onPhone()) return phoneTabs(state).flatMap((t) => (t.id === id ? [] : [t.id]));
  const { paneState } = state;
  const mine = paneState.panes.length > 1 ? paneTabs(paneState, tabPane(paneState, id)) : paneState.tabs;
  return mine.filter((t) => t !== id);
}

/**
 * The tab part of a tab's right-click menu (spec 2026-12-10-pane-tabs-design): Close tab and Close other tabs for a
 * tab, then a Move item for each side with a pane to go to (from a lone pane, right and down split the chat area).
 * A phone shows one chat at a time, so there it has no Move items.
 * The chat a pane shows without a tab (its preview) has only the Move items, which make it a tab where it lands.
 */
export function tabStripItems(id: string): MenuItem[] {
  const { paneState, moveTabToward } = useOtherBenchStore.getState();
  const phone = onPhone();
  const isTab = phone || paneState.tabs.includes(id);
  const others = isTab ? otherTabs(id) : [];
  const moves = (phone ? [] : tabMoves(paneState, id)).map((d) => ({ id: `move-${d}`, label: MOVE_LABELS[d], onSelect: () => moveTabToward(id, d) }));
  return [
    ...(isTab
      ? [
          { id: 'close-tab', label: 'Close tab', onSelect: () => closeTabs([id]) },
          { id: 'close-others', label: 'Close other tabs', disabled: others.length === 0, onSelect: () => closeTabs(others) },
        ]
      : []),
    ...moves,
  ];
}
