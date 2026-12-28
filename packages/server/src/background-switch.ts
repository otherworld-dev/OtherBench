import { engineOfMessage, engineTraits, type EngineId } from '@otherbench/core/domain/engine-traits.js';
import { childrenOf, extendToTip } from '@otherbench/core/domain/tree.js';
import type { MessageOrigin, Store } from '@otherbench/core/ports/store.js';
import type { ResolvedProfile } from '@otherbench/core/types/config.js';
import type { Container } from './container.js';

/**
 * Switching a chat to another engine while Claude Code still has helpers or
 * commands running in it (switchable-engines design, 6.2). They could edit
 * files, or start a reply, after the chat has moved on. So such a send is
 * refused until the user has the work stopped, and a turn Claude Code starts
 * by itself once another engine has replied is declined.
 */

export const BACKGROUND_RUNNING = 'Claude is still working in the background in this chat.';

/** How long stopping a chat's background work may take before the send is given up. */
export const STOP_BACKGROUND_MS = 10_000;

/** The engine whose agent works between replies. */
const BACKGROUND_ENGINE: EngineId = 'claude_code';

/** Thrown by `startTurn`, with nothing written, for a turn on another engine while the chat has background work. */
export class BackgroundRunningError extends Error {
  constructor() {
    super(BACKGROUND_RUNNING);
    this.name = 'BackgroundRunningError';
  }
}

type Streams = Pick<Container, 'streamRegistry'>;

/** Whether any of these profiles runs on an engine other than the one that works in the background. */
export function switchesEngine(profiles: ResolvedProfile[]): boolean {
  return profiles.some((p) => engineTraits(p.connection).engine !== BACKGROUND_ENGINE);
}

export function backgroundBlocksSwitch(container: Streams, chatId: string, profiles: ResolvedProfile[]): boolean {
  return switchesEngine(profiles) && container.streamRegistry.chatState(chatId).helpers.length > 0;
}

/**
 * Stops every background task of the chat, one that starts meanwhile
 * included; true once none is left, false after 10 s, or at once when a task
 * can't be stopped.
 */
export function stopBackgroundWork(container: Pick<Container, 'streamRegistry' | 'engine'>, chatId: string): Promise<boolean> {
  const { engine, streamRegistry } = container;
  const running = (): string[] => streamRegistry.chatState(chatId).helpers.map((h) => h.taskId);
  return new Promise((resolve) => {
    let over = false;
    const asked = new Set<string>();
    const finish = (stopped: boolean): void => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(stopped);
    };
    const stop = async (taskId: string): Promise<void> => {
      try {
        if (!engine.stopHelper) throw new Error('this engine stops no background tasks');
        await engine.stopHelper(chatId, taskId);
      } catch (err) {
        // One that ended by itself meanwhile is as good as stopped.
        if (over || !running().includes(taskId)) return;
        console.error(`[otherbench-server] could not stop background task ${taskId} of chat ${chatId}:`, err);
        finish(false);
      }
    };
    // The engine's answer isn't the end of a task: the chat's list without it is.
    const look = (): void => {
      if (over) return;
      const now = running();
      if (now.length === 0) return finish(true);
      for (const id of asked) if (!now.includes(id)) asked.delete(id);
      for (const id of now) {
        if (asked.has(id)) continue;
        asked.add(id);
        void stop(id);
      }
    };
    const timer = setTimeout(() => finish(false), STOP_BACKGROUND_MS);
    const unsubscribe = streamRegistry.subscribe(chatId, (event) => {
      if (event.type === 'helpers') look();
    });
    look();
  });
}

/**
 * Whether another engine has replied on the chat's branch after this message.
 * A reply whose engine can't be told (its connection is gone, and it never had
 * a session) doesn't count: no switch is known of. Reads no message's content,
 * as every turn Claude Code starts by itself asks this.
 */
export function anotherEngineRepliedAfter(store: Store, chatId: string, messageId: string): boolean {
  const headId = store.chats.get(chatId)?.headMessageId;
  const path = headId ? store.messages.pathIds(headId) : [];
  if (!headId || path.length === 0) return false;
  const line = new Set(store.messages.pathIds(messageId));
  // The head and all below it, and what is above it as far as this message or where its branch left the head's.
  const rows = store.messages.originsFrom(path.find((id) => !line.has(id)) ?? headId);
  const branch = [...path, ...extendToTip(rows, headId).map((m) => m.id)];
  // The message itself when it is on the branch; else where its own branch left it, so a reply written in its place counts.
  const after = new Set(branch.slice(branch.findLastIndex((id) => line.has(id)) + 1));
  // A compare nobody has picked from ends the branch: any of its replies counts, unless this message is under one of them.
  const open = childrenOf(rows, branch.at(-1)!);
  if (!open.some((m) => line.has(m.id))) for (const m of open) after.add(m.id);
  const isOther = (m: MessageOrigin): boolean => {
    const engine = engineOfMessage(m, (id) => store.connections.get(id)?.kind ?? null);
    return engine !== null && engine !== BACKGROUND_ENGINE;
  };
  return rows.some((m) => after.has(m.id) && isOther(m));
}

/** Chats being switched now, by store (one per server): how many sends to another engine are under way in each. */
const switching = new WeakMap<Store, Map<string, number>>();

/**
 * Marks the chat as being switched to another engine, from before its
 * background work is stopped until the new reply is on its branch, so a turn
 * Claude Code starts in between is declined too. Returns what ends the mark.
 */
export function switchStarted(store: Store, chatId: string): () => void {
  const chats = switching.get(store) ?? new Map<string, number>();
  switching.set(store, chats);
  chats.set(chatId, (chats.get(chatId) ?? 0) + 1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const left = (chats.get(chatId) ?? 1) - 1;
    if (left > 0) chats.set(chatId, left);
    else chats.delete(chatId);
  };
}

export function isSwitching(store: Store, chatId: string): boolean {
  return switching.get(store)?.has(chatId) ?? false;
}

/**
 * Runs `start`, which starts a reply on `profiles`. When Claude works in the
 * background in the chat and a profile is on another engine, it throws a
 * `BackgroundRunningError` instead, with nothing written, unless the user said
 * to stop that work (`stopBackground`) and it has all stopped. A second such
 * request while one is stopping it is refused, so a message goes out once.
 * `start` is told whether it waited for that: up to 10 s, in which the chat
 * may have changed.
 */
export async function stopThenStart<T>(container: Pick<Container, 'store' | 'streamRegistry' | 'engine'>, i: { chatId: string; profiles: ResolvedProfile[]; stopBackground: boolean }, start: (waited: boolean) => Promise<T>): Promise<T> {
  if (!switchesEngine(i.profiles)) return start(false);
  const blocked = (): boolean => backgroundBlocksSwitch(container, i.chatId, i.profiles);
  const stop = blocked();
  if (stop && (!i.stopBackground || isSwitching(container.store, i.chatId))) throw new BackgroundRunningError();
  const ended = switchStarted(container.store, i.chatId);
  try {
    if (stop && (!(await stopBackgroundWork(container, i.chatId)) || blocked())) throw new BackgroundRunningError();
    return await start(stop);
  } finally {
    ended();
  }
}

/** Whether a turn Claude Code starts by itself after this message comes too late: the chat is, or is being, carried on by another engine. */
export function movedToAnotherEngine(store: Store, chatId: string, messageId: string): boolean {
  return isSwitching(store, chatId) || anotherEngineRepliedAfter(store, chatId, messageId);
}
