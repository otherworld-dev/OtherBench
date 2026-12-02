import { isModePlace } from './mode.js';
import { useOtherBenchStore } from './store.js';

/**
 * Shows a chat just started from something in a pane or the Code panel: in the pane, not made a tab, as the sidebar's
 * "+ New chat" does. In a tab set it joins the set, rather than taking the window off to the chat's own mode.
 */
export function showNewChat(chatId: string): void {
  const { mode, showAsTab, setActiveChatId } = useOtherBenchStore.getState();
  if (isModePlace(mode)) setActiveChatId(chatId);
  else showAsTab(chatId);
}
