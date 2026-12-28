import type { EngineId } from '../../domain/engine-traits.js';

/** What one engine session holds. A session is a cache of the stored messages; this says which replies are in it. */
export interface EngineSession {
  chatId: string;
  engine: EngineId;
  sessionId: string;
  /** The replies the session holds, in the order it got them. */
  messageIds: string[];
  /** The session may no longer match the stored messages, so it must not be resumed as it is. */
  unsafe: boolean;
  /** The session was once sent a block of what another engine did meanwhile, so it holds more than its replies say. */
  caughtUp: boolean;
}

/** Engine sessions (migration 069): local to this machine, never synced, deleted with their chat. */
export interface EngineSessionStore {
  get(engine: EngineId, sessionId: string): EngineSession | null;
  /** Adds the reply to the end of the session's list, making the row if new. A reply already last is not added twice. `caughtUp` sets the session's flag for good. */
  hold(input: { chatId: string; engine: EngineId; sessionId: string; messageId: string; caughtUp?: boolean }): void;
  /** Makes no row. */
  markUnsafe(engine: EngineId, sessionId: string): void;
  /** Every session holding this reply. */
  markUnsafeHolding(messageId: string): void;
}
