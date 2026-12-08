import type { App } from '@otherbench/core/ports/store.js';
import { api } from '../../state/api.js';
import { showNewChat } from '../../state/showNewChat.js';
import { useOtherBenchStore } from '../../state/store.js';

/** A pull request or a discussion, as far as starting a chat on it goes. */
export interface ChatRef {
  /** `#12` for a pull request, `Discussion #4` for a discussion. */
  label: string;
  title: string;
  url: string;
  body: string;
  /** A pull request's head branch. */
  branch?: string;
}

/** What the new chat's box starts with: the label and title, the URL, the branch when there is one, then the body. */
export function refDraft(ref: ChatRef): string {
  const head = [`${ref.label} ${ref.title}`, ref.url, ...(ref.branch ? [`Branch: ${ref.branch}`] : [])].join('\n');
  return ref.body.trim() === '' ? head : `${head}\n\n${ref.body}`;
}

/**
 * "Start a chat on this" for a pull request or a discussion (spec
 * 2026-12-08-git-tab-design): a new chat in the app, titled after it, opened,
 * with it in the composer. Never sent, as `startChatFromIssue` leaves an issue
 * when no start command is set: the user adds direction first.
 */
export async function startChatFromRef(app: App, ref: ChatRef): Promise<void> {
  const chat = await api.chats.create({ appId: app.id, title: `${ref.label} ${ref.title}` });
  const { upsertChat, prefillComposer } = useOtherBenchStore.getState();
  upsertChat(chat);
  prefillComposer(chat.id, refDraft(ref));
  showNewChat(chat.id);
}
