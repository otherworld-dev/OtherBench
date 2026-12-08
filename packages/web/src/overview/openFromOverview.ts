import { useGitTab } from '../code/git/gitTabState.js';
import { openCardInBrowser } from '../code/openDeckCard.js';
import { NARROW_BREAKPOINT } from '../lib/useMediaQuery.js';
import { appTabId } from '../state/appTab.js';
import { useFeatures } from '../state/features.js';
import { sentElsewhere, useOtherBenchStore, type IssueState } from '../state/store.js';

/**
 * Where a click in the Overview goes. Each closes the Overview (the store's
 * navigation actions do) and, for an app, an issue or a card, brings the Code panel into
 * view on it, as `code/openDeckCard.ts` does: expanded if collapsed, or the
 * overlay on a narrow window. When Code mode (or, for a chat, its mode) is in
 * another window, the click goes to that window instead (desktop/windows.ts),
 * which opens it the same way.
 */
export function openChat(chatId: string): void {
  useOtherBenchStore.getState().setActiveChatId(chatId);
}

export function openApp(appId: string): void {
  if (sentElsewhere('code', { kind: 'app', appId })) return;
  const state = useOtherBenchStore.getState();
  state.openAppHome(appId);
  state.setCodePanelTab('issues');
  // With the Git tab standing in for Issues, this is what opens it on its Issues view.
  useGitTab.getState().requestIssues();
  showPanel();
}

function showPanel(): void {
  const state = useOtherBenchStore.getState();
  const narrow = typeof window.matchMedia === 'function' && window.matchMedia(NARROW_BREAKPOINT).matches;
  if (narrow) state.setInspectorOverlayOpen(true);
  else if (state.inspectorCollapsed) state.setInspectorCollapsed(false);
}

export function openIssue(appId: string, n: number, state: IssueState): void {
  if (sentElsewhere('code', { kind: 'issue', appId, n, state })) return;
  const store = useOtherBenchStore.getState();
  store.openAppHome(appId);
  store.setCodePanelTab('issues');
  useGitTab.getState().requestIssues();
  store.setIssueView(appTabId(appId), { state, selected: n });
  showPanel();
}

export function openCard(appId: string, cardId: number): void {
  // With Nextcloud or its Deck turned off there is no Deck view to open it in (spec 2026-12-08-nextcloud-tab-design).
  const features = useFeatures.getState();
  if (!features.nextcloud || !features.deck) {
    void openCardInBrowser(cardId);
    return;
  }
  if (sentElsewhere('code', { kind: 'card', appId, cardId })) return;
  const store = useOtherBenchStore.getState();
  store.openAppHome(appId);
  store.setCodePanelTab('deck');
  store.setDeckView(appTabId(appId), { selected: cardId });
  showPanel();
}
