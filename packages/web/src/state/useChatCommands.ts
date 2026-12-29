import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { OWN_COMMANDS, type CommandRow } from '@otherbench/core/domain/context-lines.js';
import { api } from './api.js';
import { onAppEvent } from './appEventListeners.js';

const REFETCH_AFTER_MS = 60_000;

/** Shown (as the menu's muted last row) when the chat's own commands couldn't be loaded. Same wording as the server's fallback. */
export const COMMANDS_LOAD_WARNING = "Couldn't load this chat's own commands.";

type Entry = { commands: CommandRow[]; warning: string | null; at: number; failed: boolean };

/**
 * The commands the `/` menu offers. Starts as OtherBench's own (`own`: a chat on Claude Code has them, others none), fetches the chat's full list once per
 * (chat, profile) the first time `enabled`, and again when enabled 60 s or more after the last fetch
 * (or at once after a failed one). Lists are kept per (chat, profile), and a response always lands in its
 * own slot, so closing the menu or switching chats mid-fetch loses nothing. All are fetched again once a
 * project's commands were allowed.
 */
export function useChatCommands(chatId: string, profileId: string | null, enabled: boolean, own: boolean): { commands: CommandRow[]; warning: string | null } {
  const [cache, setCache] = useState<Record<string, Entry>>({});
  const [allowed, setAllowed] = useState(0);
  useEffect(
    () =>
      onAppEvent((event) => {
        if (event.type !== 'project-skills-changed') return;
        // An answer still on its way is from before.
        inFlight.current = new Set();
        setCache({});
        setAllowed((n) => n + 1);
      }),
    []
  );
  const start = own ? [...OWN_COMMANDS] : [];
  const startNow = useEffectEvent(() => start);
  const inFlight = useRef(new Set<string>());
  const key = `${chatId}\n${profileId ?? ''}`;
  const entry = cache[key];
  // Read inside the effect without re-running it when an answer lands (a failed fetch must not retry in a loop).
  const currentEntry = useEffectEvent(() => entry);

  useEffect(() => {
    if (!enabled || !profileId || inFlight.current.has(key)) return;
    const have = currentEntry();
    if (have && !have.failed && Date.now() - have.at < REFETCH_AFTER_MS) return;
    inFlight.current.add(key);
    const flights = inFlight.current;
    const failedWith = startNow();
    const settle = (next: Entry): void => {
      if (inFlight.current !== flights) return;
      flights.delete(key);
      setCache((c) => ({ ...c, [key]: next }));
    };
    Promise.resolve(api.chats.commands(chatId, profileId))
      .then((res) => {
        if (!Array.isArray(res?.commands)) throw new Error('unexpected commands response');
        settle({ commands: res.commands, warning: res.warning ?? null, at: Date.now(), failed: false });
      })
      .catch((err: unknown) => {
        console.error(`[otherbench-web] failed to load commands for chat ${chatId}:`, err);
        settle({ commands: failedWith, warning: COMMANDS_LOAD_WARNING, at: Date.now(), failed: true });
      });
  }, [enabled, chatId, profileId, key, allowed]);

  return { commands: entry?.commands ?? start, warning: entry?.warning ?? null };
}
