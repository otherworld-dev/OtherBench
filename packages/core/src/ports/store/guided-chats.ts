import type { GuidedChat } from '../../domain/guided.js';

/**
 * Guided chats (migration 059, docs/features/guided-chats.md): which chats an add-on made as guided chats, with what
 * it handed in. Local to this machine and never synced. TurnRunner reads it for every turn, so a chat listed here
 * always runs under the guided rules, whatever its profile says. Only the server's guided runner writes it.
 */
export interface GuidedChatStore {
  /** Marks a chat as a guided chat. Called before the chat's first turn. */
  add(row: Omit<GuidedChat, 'endedReason' | 'createdAt' | 'unattended'> & { createdAt?: number; unattended?: boolean }): void;
  /** The chat's row, or null for any other chat. */
  get(chatId: string): GuidedChat | null;
  /** One add-on's guided chats, oldest first. */
  listForAddon(addonId: string): GuidedChat[];
  /** Ends the chat: no turn runs in it again. The first reason given is kept. */
  end(chatId: string, reason: string): void;
}
