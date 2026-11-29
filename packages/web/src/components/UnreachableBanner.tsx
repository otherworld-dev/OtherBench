import { useState, type JSX } from 'react';
import type { Chat } from '@otherbench/core/ports/store.js';
import { ApiError, api } from '../state/api.js';
import { machineName, remoteUnreachable, remoteVersionMismatch } from '../state/machines.js';
import { useOtherBenchStore } from '../state/store.js';

/**
 * Shown on a chat that runs on another machine which can't be reached (v2
 * spec §5): offers to run it here instead. That moves the chat; its folder
 * is then resolved on this machine, and the folder prompt takes over if it
 * isn't here. Once moved, it says so until dismissed, since nothing else on
 * screen changes. The same for a machine that is reachable but runs another
 * version of OtherBench: nothing but Stop reaches it until one of the two is
 * updated, so the server's reason is shown, with the same offer.
 */
export function UnreachableBanner({ chat }: { chat: Chat }): JSX.Element | null {
  const machines = useOtherBenchStore((s) => s.machines);
  const upsertChat = useOtherBenchStore((s) => s.upsertChat);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The chat this banner moved here, and this machine's name. */
  const [moved, setMoved] = useState<{ chatId: string; name: string } | null>(null);
  if (moved && moved.chatId === chat.id && chat.runsOn === machines?.self.id) {
    return (
      <div data-testid="moved-here" role="status" className="mx-4 mb-2 flex items-center gap-2 rounded border border-[var(--border)] bg-[var(--bg-raised)] p-3 text-sm">
        <span className="flex-1">This chat now runs on {moved.name}. Send a message to carry on.</span>
        <button type="button" onClick={() => setMoved(null)} aria-label="Dismiss" className="rounded px-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-sunken)]">
          ×
        </button>
      </div>
    );
  }
  const unreachable = !!machines && remoteUnreachable(machines, chat);
  const versions = unreachable ? null : remoteVersionMismatch(machines, chat);
  if (!machines || (!unreachable && !versions)) return null;
  const name = machineName(machines, chat.runsOn);

  async function runHere(): Promise<void> {
    if (!machines) return;
    setBusy(true);
    setError(null);
    try {
      upsertChat(await api.chats.patch(chat.id, { runsOn: machines.self.id }));
      setMoved({ chatId: chat.id, name: machines.self.name });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't move the chat. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  // A locked chat (a job or guided chat) runs only on the machine that made it: it is never offered to run here.
  if ((chat.locked ?? null) !== null) {
    return (
      <div data-testid="unreachable-locked" role="status" className="mx-4 mb-2 rounded border border-[var(--warn)] bg-[var(--bg-raised)] p-3 text-sm">
        {versions ?? <>This chat runs on {name}, which isn&apos;t reachable.</>} It runs only there, so it can&apos;t be moved here: wait for {name}.
      </div>
    );
  }

  return (
    <div data-testid={versions ? 'version-mismatch-banner' : 'unreachable-banner'} role="status" className="mx-4 mb-2 flex flex-wrap items-center gap-2 rounded border border-[var(--warn)] bg-[var(--bg-raised)] p-3 text-sm">
      <span className="flex-1">{versions ?? <>This chat runs on {name}, which isn&apos;t reachable. Run it here instead?</>}</span>
      <button
        type="button"
        onClick={() => void runHere()}
        disabled={busy}
        className="btn btn-primary px-2.5 py-1"
      >
        Run here
      </button>
      {error && (
        <p role="alert" className="w-full text-xs text-[var(--danger)]">
          {error}
        </p>
      )}
    </div>
  );
}
