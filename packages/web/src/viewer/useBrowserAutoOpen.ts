import { useEffect, useRef } from 'react';
import type { CanonMessage } from '@otherbench/core/types/messages.js';
import { matchesNow, PHONE_BREAKPOINT } from '../lib/useMediaQuery.js';
import { useViewerStore } from './state.js';

/** The `browser` tool calls in `messages`, with whether their reply is still running. */
export function browserCalls(messages: readonly CanonMessage[]): { messageId: string; callId: string; live: boolean }[] {
  const out: { messageId: string; callId: string; live: boolean }[] = [];
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type === 'tool-call' && p.name === 'browser') out.push({ messageId: m.id, callId: p.id, live: m.status === 'streaming' });
    }
  }
  return out;
}

/**
 * Opens the chat's viewer on its browser when a running reply starts using it
 * (spec 2026-10-12-model-browser-design §6): once per reply, so its later
 * calls don't pull the viewer back from whatever the user turned to, and not
 * at all if the user closed the viewer while that reply was running. Calls
 * already in the chat when it's shown are history, never news. Never on a
 * phone, where the viewer covers the chat.
 */
export function useBrowserAutoOpen(chatId: string | null, messages: readonly CanonMessage[], viewerOpen: boolean): void {
  const seen = useRef<{ chatId: string | null; ids: Set<string> }>({ chatId: null, ids: new Set() });
  const closedDuring = useRef(new Set<string>());
  /** The replies the viewer has already been opened for. */
  const openedFor = useRef(new Set<string>());
  const prev = useRef<{ chatId: string | null; open: boolean }>({ chatId, open: viewerOpen });

  useEffect(() => {
    // Switching chats isn't the user closing the viewer: `viewerOpen` is per chat.
    if (prev.current.chatId === chatId && prev.current.open && !viewerOpen) {
      // The user closed the viewer: every reply running now keeps it closed.
      for (const m of messages) if (m.status === 'streaming') closedDuring.current.add(m.id);
    }
    prev.current = { chatId, open: viewerOpen };
  }, [chatId, viewerOpen, messages]);

  useEffect(() => {
    if (chatId === null) return;
    const calls = browserCalls(messages);
    if (seen.current.chatId !== chatId) {
      seen.current = { chatId, ids: new Set(calls.map((c) => c.callId)) };
      return;
    }
    for (const c of calls) {
      if (seen.current.ids.has(c.callId)) continue;
      seen.current.ids.add(c.callId);
      if (!c.live || closedDuring.current.has(c.messageId) || openedFor.current.has(c.messageId)) continue;
      if (matchesNow(PHONE_BREAKPOINT)) continue;
      openedFor.current.add(c.messageId);
      useViewerStore.getState().openItem(chatId, { kind: 'browser' });
    }
  }, [chatId, messages]);
}
