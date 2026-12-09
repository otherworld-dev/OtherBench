import { useEffect, useRef, useState, type JSX } from 'react';
import type { Chat } from '@otherbench/core/ports/store.js';
import { api } from '../state/api.js';
import { useOtherBenchStore } from '../state/store.js';
import { toast } from '../lib/toasts.js';
import { useSectionSummary } from './InspectorSection.js';

/** How long after the last keystroke the note is saved. */
export const NOTES_SAVE_DELAY_MS = 800;

/** The longest note the server takes (PATCH /chats/:id), counted as the browser counts a textarea's maxLength. */
export const NOTES_MAX_LENGTH = 10_000;

/** The longest summary shown in the section's header. */
const SUMMARY_MAX = 60;

/** The note's first line with any text on it, cut to fit the section header; 'None' when there is none. */
function summaryOf(text: string): string {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l !== '');
  if (!line) return 'None';
  return line.length > SUMMARY_MAX ? `${line.slice(0, SUMMARY_MAX)}…` : line;
}

/** Saves `text` as chat `chatId`'s note (empty is none) and puts the chat the server returns in the store. */
async function saveNote(chatId: string, text: string): Promise<void> {
  const updated = await api.chats.patch(chatId, { notes: text === '' ? null : text });
  useOtherBenchStore.getState().upsertChat(updated);
}

/** The chat's note as the store has it now (a sync or another window may have changed it), or undefined when it isn't there. */
function storeNote(chatId: string): string | undefined {
  const chat = useOtherBenchStore.getState().chats.find((c) => c.id === chatId);
  return chat ? (chat.notes ?? '') : undefined;
}

/** What a failed save says. */
function failureText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The Inspector's My notes section (spec 2026-12-09-chat-notes-design): the user's own note on the chat, never sent to
 * a model. Keyed by chat id in the Inspector, so a save always goes to the chat it was typed in. It saves a moment after
 * typing stops, and at once on blur or when the chat changes. While the box has focus or a save is pending, a change
 * arriving from elsewhere (another window, a paired machine) doesn't replace what is being typed.
 */
export function InspectorNotes({ chat }: { chat: Chat }): JSX.Element {
  const chatId = chat.id;
  const stored = chat.notes ?? '';
  const [text, setText] = useState(stored);
  const [seen, setSeen] = useState(stored);
  const [focused, setFocused] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The last note this box saved (what the server has, when the chat isn't in the store), and the text as last typed:
  // read by the timer and on unmount.
  const saved = useRef(stored);
  const latest = useRef(stored);
  // Bumped on every edit, so a save that finishes after more typing leaves the box marked pending.
  const edits = useRef(0);

  // A change from elsewhere: taken unless the user is busy with the box.
  if (stored !== seen) {
    setSeen(stored);
    if (!focused && !pending) setText(stored);
  }

  useSectionSummary(summaryOf(text));

  function cancelTimer(): void {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }

  /** The note as stored now: the store's copy, so a change synced in since the last save counts. */
  function storedNow(): string {
    return storeNote(chatId) ?? saved.current;
  }

  async function save(value: string): Promise<void> {
    cancelTimer();
    const at = edits.current;
    if (value === storedNow()) {
      setPending(false);
      return;
    }
    try {
      await saveNote(chatId, value);
      saved.current = value;
      setError(null);
    } catch (err) {
      console.error(`[otherbench-web] failed to save the note on chat ${chatId}:`, err);
      setError(`Couldn't save the note: ${failureText(err)}`);
    } finally {
      if (edits.current === at) setPending(false);
    }
  }

  // Leaving the chat (or closing the Inspector) saves what is still waiting, to this chat.
  useEffect(
    () => () => {
      if (timer.current === null) return;
      clearTimeout(timer.current);
      timer.current = null;
      const value = latest.current;
      if (value === (storeNote(chatId) ?? saved.current)) return;
      // The box is gone, so a failure is said in a toast that opens the chat again.
      saveNote(chatId, value).catch((err: unknown) => {
        console.error(`[otherbench-web] failed to save the note on chat ${chatId}:`, err);
        const title = useOtherBenchStore.getState().chats.find((c) => c.id === chatId)?.title ?? 'this chat';
        toast({ text: `Couldn't save your note on ${title}: ${failureText(err)}`, tone: 'error', chatId });
      });
    },
    [chatId]
  );

  return (
    <div className="space-y-1">
      <textarea
        aria-label="My notes"
        value={text}
        rows={4}
        maxLength={NOTES_MAX_LENGTH}
        placeholder="Only you see this. What was this chat doing?"
        onChange={(e) => {
          const value = e.target.value;
          setText(value);
          latest.current = value;
          edits.current += 1;
          setPending(true);
          cancelTimer();
          timer.current = setTimeout(() => void save(latest.current), NOTES_SAVE_DELAY_MS);
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          // Typing still waiting, or a change from elsewhere that came in while the box had focus and differs from it.
          if (timer.current !== null || text !== storedNow()) void save(text);
        }}
        className="w-full resize-y rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-sm text-[var(--text)] placeholder:text-[var(--text-faint)] focus:border-[var(--accent)] focus:outline-none"
      />
      {error && (
        <p role="alert" className="text-xs text-[var(--danger)]">
          {error}
        </p>
      )}
    </div>
  );
}
