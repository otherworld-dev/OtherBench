import { useState, type JSX } from 'react';
import { api } from '../state/api.js';
import { useOtherBenchStore } from '../state/store.js';

/** The chat's own switch for the fresh chat card; "Don't ask again for this chat" on the card unticks it. */
export function FreshChatSwitch({ chatId }: { chatId: string }): JSX.Element {
  const suggest = useOtherBenchStore((s) => s.chats.find((c) => c.id === chatId)?.handoverSuggest !== false);
  const upsertChat = useOtherBenchStore((s) => s.upsertChat);
  const [error, setError] = useState<string | null>(null);

  async function save(handoverSuggest: boolean): Promise<void> {
    setError(null);
    try {
      upsertChat(await api.chats.patch(chatId, { handoverSuggest }));
    } catch (err) {
      console.error('[otherbench-web] failed to change whether this chat suggests a fresh one:', err);
      setError(err instanceof Error ? err.message : "Couldn't save. Please try again.");
    }
  }

  return (
    <>
      <label className="mb-2 flex items-center gap-2 text-xs">
        <input type="checkbox" checked={suggest} onChange={(e) => void save(e.target.checked)} />
        Suggest a fresh chat when this gets big
      </label>
      {error && <p role="alert" className="mb-2 text-xs text-[var(--danger)]">{error}</p>}
    </>
  );
}
