import type { ChatEngine } from '@otherbench/core/ports/chat-engine.js';

const NOT_SET_UP = 'Codex is not set up on this machine.';

/** Stands in for the Codex engine until there is one: every reply on it fails in words. */
export const codexUnavailable: ChatEngine = {
  async *stream() {
    yield { type: 'error', error: { kind: 'unknown', message: NOT_SET_UP, retryable: false } };
  },
  listModels: async () => [],
  testConnection: async () => ({ ok: false, message: NOT_SET_UP, latencyMs: 0 }),
};
