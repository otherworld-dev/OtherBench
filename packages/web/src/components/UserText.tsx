import { useState, type JSX } from 'react';

/** A user message longer than this shows its start, folded: past this many lines, or characters for one long line. */
const USER_TEXT_LINES = 40;
const USER_TEXT_CHARS = 4000;

/** The start a long user message is folded to, or null when it's short enough to show whole. */
export function userTextPreview(text: string): string | null {
  const lines = text.split('\n');
  if (lines.length <= USER_TEXT_LINES && text.length <= USER_TEXT_CHARS) return null;
  return lines.slice(0, USER_TEXT_LINES).join('\n').slice(0, USER_TEXT_CHARS);
}

/**
 * A user message's plain text, folded when it's long. A pasted log of 2,500 lines laid out at 60,000px and froze the
 * window for over 100ms each time its chat opened; its start says what it is, and the rest is a click away.
 * `reveal` opens it (find going to a match in the folded part), and it stays open after, as if Show all was clicked.
 */
export function UserText({ text, reveal }: { text: string; reveal: boolean }): JSX.Element {
  const [open, setOpen] = useState(reveal);
  const [revealed, setRevealed] = useState(reveal);
  if (reveal !== revealed) {
    setRevealed(reveal);
    if (reveal) setOpen(true);
  }
  const preview = userTextPreview(text);
  if (preview === null) return <>{text}</>;
  const lines = text.split('\n').length;
  const size = lines > USER_TEXT_LINES ? `${lines.toLocaleString()} lines` : `${text.length.toLocaleString()} characters`;
  return (
    <>
      {open ? text : preview}
      {!open && '…'}
      <span data-find-skip="" className="mt-1 block">
        <button type="button" onClick={() => setOpen(!open)} className="btn px-2 py-0.5 text-xs">
          {open ? 'Show less' : `Show all (${size})`}
        </button>
      </span>
    </>
  );
}
