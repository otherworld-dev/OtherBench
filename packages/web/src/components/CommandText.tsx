import { useState, type JSX } from 'react';
import { commandOf, filledTextOf, typedTexts } from '@otherbench/core/domain/commands.js';
import type { CanonMessage, Part } from '@otherbench/core/types/messages.js';
import { messageFindText } from '../lib/chatFind.js';
import { UserText, userTextPreview } from './UserText.js';

type TextPart = Extract<Part, { type: 'text' }>;

/** The part of a user's message that was made from a command, or null. */
export function commandPartOf(parts: readonly Part[]): TextPart | null {
  return parts.find((part): part is TextPart => commandOf(part) !== null) ?? null;
}

/** What of a user's message shows before anything is unfolded, or null when all of it does: find unfolds one whose match is past it. */
export function foldedTextOf(message: CanonMessage): string | null {
  const command = commandPartOf(message.parts);
  if (command === null) return userTextPreview(messageFindText(message));
  const typed = typedTexts([command])[0]!;
  return userTextPreview(typed) ?? typed;
}

/** A command the user sent, as typed, with what it was filled in to folded beneath. `reveal` opens it, as for `UserText`. */
export function CommandText({ part, reveal }: { part: TextPart; reveal: boolean }): JSX.Element {
  const [open, setOpen] = useState(reveal);
  const [revealed, setRevealed] = useState(reveal);
  if (reveal !== revealed) {
    setRevealed(reveal);
    if (reveal) setOpen(true);
  }
  return (
    <>
      <div className="font-mono">
        <UserText text={typedTexts([part])[0]!} reveal={reveal} />
      </div>
      <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)} className="mt-1 rounded border border-[var(--border)] bg-[var(--bg-sunken)] px-2 py-1">
        <summary data-find-skip="" className="cursor-pointer text-xs font-medium text-[var(--text-muted)] select-none">
          What was sent
        </summary>
        <div className="mt-1">{filledTextOf(part)}</div>
      </details>
    </>
  );
}
