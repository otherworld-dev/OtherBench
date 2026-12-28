import { toast } from '../lib/toasts.js';
import { api } from './api.js';
import { useOtherBenchStore } from './store.js';
import { endTabRename } from './tabMenu.js';

/** Saves the title typed in a chat's tab (or a phone's top bar) and ends the renaming. */
export async function renameFromTab(chatId: string, title: string): Promise<void> {
  endTabRename();
  try {
    useOtherBenchStore.getState().upsertChat(await api.chats.patch(chatId, { title }));
  } catch (err) {
    console.error(`[otherbench-web] failed to rename chat ${chatId}:`, err);
    toast({ text: "Couldn't rename the chat.", tone: 'error' });
  }
}
