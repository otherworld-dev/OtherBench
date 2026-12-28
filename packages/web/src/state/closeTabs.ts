import { onPhone } from '../lib/useMediaQuery.js';
import { toast } from '../lib/toasts.js';
import { closePhoneTabs } from './phoneTabs.js';
import { useOtherBenchStore } from './store.js';
import { setOfPlace } from './tabSets.js';

/**
 * Closes tabs the user chose to close. In a tab set that takes them out of the set, so a toast says so and can put
 * them back; in Chat and Code mode a tab is only a tab.
 * A phone closes them its own way (state/phoneTabs.ts).
 */
export function closeTabs(ids: readonly string[]): void {
  if (onPhone()) {
    closePhoneTabs(ids);
    return;
  }
  const { mode, paneState, tabSets, closeTab } = useOtherBenchStore.getState();
  const before = paneState.tabs;
  const closed = ids.filter((id) => before.includes(id));
  closed.forEach(closeTab);
  const set = tabSets.find((s) => s.id === setOfPlace(mode));
  if (!set || closed.length === 0) return;
  toast({
    text: closed.length === 1 ? `Taken out of ${set.name}.` : `${closed.length} tabs taken out of ${set.name}.`,
    tone: 'ok',
    action: { label: 'Undo', run: () => useOtherBenchStore.getState().putTabsBack(set.id, closed, before) },
  });
}
