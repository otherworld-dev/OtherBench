import { codeAppsOnly } from './codeAppsOnly.js';
import { isModePlace } from './mode.js';
import { useOtherBenchStore } from './store.js';

/**
 * Shows a chat the user just started, from the sidebar, a pane or the Code panel. An app's chat becomes a tab while
 * Code mode lists apps only, as one picked from the app's pop-out does: with no row in the sidebar, a chat that isn't
 * a tab is lost from view when the next one opens. Otherwise it shows in the pane and isn't made a tab, as a click on
 * its row does. In a tab set it joins the set, rather than taking the window off to the chat's own mode.
 */
export function showNewChat(chatId: string): void {
  const { mode, chats, showAsTab, setActiveChatId } = useOtherBenchStore.getState();
  const inApp = chats.some((c) => c.id === chatId && c.appId !== null);
  if (!isModePlace(mode) || (inApp && codeAppsOnly())) showAsTab(chatId);
  else setActiveChatId(chatId);
}
