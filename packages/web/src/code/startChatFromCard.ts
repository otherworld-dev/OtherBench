import { fillStartCommand } from '@otherbench/core/domain/settings.js';
import type { App } from '@otherbench/core/ports/store.js';
import type { DeckCardDetail } from '@otherbench/core/types/nextcloud.js';
import { api } from '../state/api.js';
import { useFeatures } from '../state/features.js';
import { showNewChat } from '../state/showNewChat.js';
import { useOtherBenchStore } from '../state/store.js';
import { sendStartCommand } from './sendStartCommand.js';

/** What the new chat's box starts with: "Deck #N" and the title, the card's URL, then its description when it has one. */
export function cardDraft(card: DeckCardDetail): string {
  const head = `Deck #${card.id} ${card.title}\n${card.url}`;
  return card.description.trim() === '' ? head : `${head}\n\n${card.description}`;
}

/**
 * "Start a chat on this" for a Deck card (spec 2026-10-22-nextcloud-tabs,
 * Goal 2), as `startChatFromIssue` does for an issue: a new chat in the app,
 * titled after the card ("d123 Title"), opened. With a Deck start command in
 * Settings (e.g. `/start {card}`) that command is sent at once, as `/start
 * d123`; without one the card goes in its composer, unsent. The chat is put in
 * the store before it is opened, and its Deck view opens on the card, in the
 * card's column, so the card is at hand while the chat works on it, or with
 * `onList` on that column (the Code panel's starts, which go back to the board
 * once the chat is made). A failed create opens nothing and rejects; a failed
 * send is `sendStartCommand`'s.
 */
export async function startChatFromCard(app: App, card: DeckCardDetail, { onList = false }: { onList?: boolean } = {}): Promise<void> {
  const chat = await api.chats.create({ appId: app.id, title: `d${card.id} ${card.title}` });
  const { upsertChat, prefillComposer, cacheDeckCard, setDeckView } = useOtherBenchStore.getState();
  upsertChat(chat);
  cacheDeckCard(card);
  setDeckView(chat.id, { stackId: card.stackId, selected: onList ? null : card.id });
  const command = fillStartCommand(useFeatures.getState().deckStartCommand, '{card}', `d${card.id}`);
  if (command === null) prefillComposer(chat.id, cardDraft(card));
  showNewChat(chat.id);
  if (command !== null) await sendStartCommand(chat, command);
}
