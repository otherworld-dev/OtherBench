import type { JSX } from 'react';
import type { Chat } from '@otherbench/core/ports/store.js';

/** Marks an add-on's guided chat wherever it is listed: it can't read or change the app's folder, whatever app it is under. */
export function ReadOnlyChip({ chat }: { chat: Pick<Chat, 'guided'> | null | undefined }): JSX.Element | null {
  if (!chat?.guided) return null;
  return (
    <span data-testid="read-only-chip" title={`A guided chat from ${chat.guided.addonName}: it has only that add-on's tools, and none of the app's folder, tools or notes`} className="shrink-0 rounded border border-[var(--border)] px-1 text-[0.6875rem] text-[var(--text-muted)]">
      Read-only
    </span>
  );
}
