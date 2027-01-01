import type { JSX } from 'react';
import { isAppIncognito, isIncognito } from '@otherbench/core/domain/chat-lock.js';
import type { Chat } from '@otherbench/core/ports/store.js';
import { IncognitoIcon } from './icons.js';

/**
 * Shown on an incognito chat (docs/features/incognito-chat.md): it starts blank, with none of the user's memory,
 * projects or notes, and nothing of it is remembered or found by another chat. One in an app has the app's folder.
 */
export function IncognitoBanner({ chat }: { chat: Chat }): JSX.Element | null {
  if (!isIncognito(chat)) return null;
  return (
    <div data-testid="incognito-banner" role="note" className="mx-4 mb-2 flex items-center gap-2 rounded border border-[var(--border)] bg-[var(--bg-raised)] p-3 text-sm">
      <IncognitoIcon className="shrink-0" />
      <span>
        <span className="font-medium">Incognito: no memory goes in or comes out.</span>{' '}
        <span className="text-[var(--text-muted)]">
          {isAppIncognito(chat)
            ? "This chat can work on the app's code, but gets none of your memory, notes, CLAUDE.md or skills. Nothing from it is remembered or found by other chats."
            : 'This chat starts blank, with none of your memory, projects or notes, and nothing from it is remembered or found by other chats.'}
        </span>
      </span>
    </div>
  );
}
